import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { extractArchive, sha256File, type ArchiveLimits } from './archive';
import type { AllowlistStore } from './allowlist';
import type { CiRunnerConfig } from './config';
import { CiError, asCiError } from './errors';
import type { CiExecutor } from './executor';
import type { KeyInstallOptions, KeyStore } from './keys';
import type { Logger } from './logger';
import { assertPackageTreeIsClean, assertProjectAppId, readProjectConfig } from './packaging';
import { TaskQueue } from './queue';
import {
  isTerminalStatus,
  type CiAction,
  type CiAllowlistSnapshot,
  type CiDiskStatus,
  type CiKeyStatus,
  type CiRunnerStatus,
  type CiTask,
  type CiTaskResult
} from './protocol';
import { redactText, sanitizeActor, sanitizeDesc, sanitizeVersion } from './security';
import { nowIso } from './time';

export interface CiServiceOptions {
  config: CiRunnerConfig;
  keys: KeyStore;
  allowlist?: AllowlistStore;
  executor: CiExecutor;
  logger: Logger;
  limits: ArchiveLimits;
}

export interface SubmitTaskInput {
  appid: string;
  action: CiAction;
  version?: string;
  desc?: string;
  packagePath: string;
  sha256: string;
  bytes: number;
  files?: number;
  actor?: string | null;
  force?: boolean;
}

export interface SubmitTaskResult {
  task: CiTask;
  deduplicated: boolean;
}

/**
 * 单进程任务执行器。任务状态只在内存中保留，临时文件放在 tmp/<taskId>；
 * 容器重启后不恢复、不重放，未完成任务由 NAS 标记为中断/结果未知。
 */
export class CiService {
  private readonly queue = new TaskQueue(id => this.run(id));
  private readonly tasks = new Map<string, CiTask>();
  private readonly cleanupTimers = new Map<string, NodeJS.Timeout>();
  private readonly startedAt = Date.now();
  private closed = false;

  constructor(private readonly options: CiServiceOptions) {}

  start(): void {
    this.clearStaleTemp();
    this.options.logger.info('微信 CI 执行器已启动', {
      version: this.options.config.version,
      uploadEnabled: this.options.config.allowReal,
      allowedAppids: this.options.allowlist?.list() || this.options.config.allowedAppids,
      allowlistRevision: this.options.allowlist?.snapshot().revision ?? 0
    });
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.queue.close();
    for (const timer of this.cleanupTimers.values()) clearTimeout(timer);
    this.cleanupTimers.clear();
  }

  allowlist(): CiAllowlistSnapshot | null {
    return this.options.allowlist?.snapshot() || null;
  }

  addAllowlist(appid: string, actor?: string | null): { changed: boolean; allowlist: CiAllowlistSnapshot } {
    const store = this.mustAllowlist();
    return store.add(appid, actor);
  }

  removeAllowlist(appid: string, actor?: string | null): { changed: boolean; allowlist: CiAllowlistSnapshot } {
    const store = this.mustAllowlist();
    return store.remove(appid, actor);
  }

  removeKey(appid: string): { removed: boolean; sha256: string | null } {
    if (this.closed) throw new CiError('E_SHUTTING_DOWN', '执行器正在关闭', 503);
    if (!this.options.keys.status(appid).allowed) {
      throw new CiError('E_APPID_FORBIDDEN', `AppID 不在执行器白名单：${appid}`, 403);
    }
    return this.options.keys.remove(appid);
  }

  keyStatus(appid: string): CiKeyStatus {
    return this.options.keys.status(appid);
  }

  private mustAllowlist(): AllowlistStore {
    if (!this.options.allowlist) {
      throw new CiError('E_ALLOWLIST_UNAVAILABLE', '执行器白名单存储未启用', 503);
    }
    return this.options.allowlist;
  }

  async status(appid?: string): Promise<CiRunnerStatus> {
    const key: CiKeyStatus | undefined = appid ? this.options.keys.status(appid) : undefined;
    return {
      ok: true,
      service: 'wechat-ci-runner',
      version: this.options.config.version,
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
      uploadEnabled: this.options.config.allowReal,
      queue: {
        concurrency: 1,
        pending: this.queue.pendingCount,
        running: this.queue.runningCount
      },
      disk: await this.diskStatus(),
      ...(key ? { key } : {})
    };
  }

  installKey(appid: string, content: Buffer, options: KeyInstallOptions = {}): CiKeyStatus {
    if (this.closed) throw new CiError('E_SHUTTING_DOWN', '执行器正在关闭', 503);
    return this.options.keys.install(appid, content, options);
  }

  async diskStatus(packageBytes = 0): Promise<CiDiskStatus> {
    const required = Math.max(this.options.config.minFreeDiskBytes, packageBytes * 2);
    try {
      const stat = await fsp.statfs(this.options.config.tmpDir);
      const freeBytes = Number(stat.bavail) * Number(stat.bsize);
      return { ok: freeBytes >= required, freeBytes, requiredBytes: required };
    } catch (error) {
      this.options.logger.warn('无法读取磁盘空间，跳过磁盘检查', { error: (error as Error).message });
      return { ok: true, freeBytes: -1, requiredBytes: required };
    }
  }

  async submit(input: SubmitTaskInput): Promise<SubmitTaskResult> {
    if (this.closed) throw new CiError('E_SHUTTING_DOWN', '执行器正在关闭', 503);
    if (!this.options.config.allowReal) {
      throw new CiError('E_CI_DISABLED', '远程真实上传未启用：管理员需要设置 CI_ALLOW_REAL=1 并配置私钥', 403);
    }
    const appid = String(input.appid || '').trim();
    if (input.action !== 'preview' && input.action !== 'upload') {
      throw new CiError('E_ACTION_INVALID', `不支持的操作：${input.action}`, 400);
    }
    const version = input.version ? sanitizeVersion(input.version) : undefined;
    const desc = input.desc ? sanitizeDesc(input.desc) : undefined;
    if (input.action === 'upload' && (!version || !desc)) {
      throw new CiError('E_BAD_REQUEST', '上传开发版本需要 version 和 desc', 400);
    }
    const key = this.options.keys.require(appid);

    const stat = await this.packageStat(input.packagePath);
    const actualSha = await sha256File(input.packagePath);
    if (input.sha256 && input.sha256.toLowerCase() !== actualSha) {
      throw new CiError('E_PACKAGE_HASH_MISMATCH', '上传包 SHA-256 与声明不一致', 400);
    }
    const disk = await this.diskStatus(stat.size);
    if (!disk.ok) {
      throw new CiError('E_DISK_FULL', `磁盘剩余空间不足：需要 ${disk.requiredBytes} 字节`, 507);
    }

    if (!input.force) {
      const duplicate = this.findDuplicate({ appid, action: input.action, version, desc, sha256: actualSha });
      if (duplicate) return { task: duplicate, deduplicated: true };
    }

    const id = newTaskId();
    const task: CiTask = {
      id,
      appid,
      action: input.action,
      status: 'pending',
      version,
      desc,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      progress: { percent: 0, message: '已接收上传包，等待执行', at: nowIso() },
      package: { sha256: actualSha, bytes: stat.size, files: input.files || 0, miniprogramRoot: '' },
      runnerVersion: this.options.config.version,
      actor: sanitizeActor(input.actor)
    };

    const dir = this.taskDir(id);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await moveFile(input.packagePath, this.packagePath(id));
    this.tasks.set(id, task);
    this.options.logger.info('已接收微信 CI 任务', {
      taskId: id,
      appid,
      action: input.action,
      bytes: stat.size,
      version: version || null,
      keyFingerprint: key.fingerprint,
      actor: task.actor
    });
    this.queue.push(id);
    return { task: clone(task), deduplicated: false };
  }

  get(id: string): CiTask | undefined {
    const task = this.tasks.get(id);
    return task ? clone(task) : undefined;
  }

  qrcodePath(id: string): string | undefined {
    const task = this.tasks.get(id);
    if (!task || !task.result?.qrcode) return undefined;
    const file = path.join(this.taskDir(id), 'qrcode.png');
    return fs.existsSync(file) ? file : undefined;
  }

  private async packageStat(file: string): Promise<fs.Stats> {
    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(file);
    } catch {
      throw new CiError('E_PACKAGE_MISSING', '上传包不存在', 400);
    }
    if (!stat.isFile()) throw new CiError('E_PACKAGE_INVALID', '上传包必须是普通文件', 400);
    if (stat.size <= 0) throw new CiError('E_PACKAGE_INVALID', '上传包为空', 400);
    if (stat.size > this.options.config.maxPackageBytes) {
      throw new CiError('E_PACKAGE_TOO_LARGE', `上传包超过上限：${stat.size} 字节`, 413);
    }
    return stat;
  }

  private findDuplicate(input: { appid: string; action: CiAction; version?: string; desc?: string; sha256: string }): CiTask | undefined {
    for (const task of this.tasks.values()) {
      if (task.appid !== input.appid || task.action !== input.action) continue;
      if (task.package?.sha256 !== input.sha256) continue;
      if ((task.version || '') !== (input.version || '')) continue;
      if ((task.desc || '') !== (input.desc || '')) continue;
      if (task.status === 'pending' || task.status === 'running' || task.status === 'success') return clone(task);
    }
    return undefined;
  }

  private async run(id: string): Promise<void> {
    const task = this.tasks.get(id);
    if (!task || task.status !== 'pending') return;
    const dir = this.taskDir(id);
    const inputDir = path.join(dir, 'input');
    try {
      this.update(id, {
        status: 'running',
        startedAt: nowIso(),
        progress: { percent: 2, message: '解包并校验上传产物', at: nowIso() }
      });
      const extracted = await extractArchive(this.packagePath(id), inputDir, this.options.limits);
      await assertPackageTreeIsClean(inputDir);
      const manifest = readProjectConfig(inputDir);
      assertProjectAppId(manifest, task.appid);
      this.update(id, {
        package: task.package ? { ...task.package, files: extracted.files, miniprogramRoot: manifest.miniprogramRoot } : task.package,
        progress: { percent: 5, message: '正在调用微信官方 miniprogram-ci', at: nowIso() }
      });

      const key = this.options.keys.require(task.appid);
      const current = this.tasks.get(id);
      if (!current) return;
      let lastProgressAt = 0;
      let lastPercent = -1;
      const onProgress = (percent: number, message: string): void => {
        if (!this.tasks.has(id)) return;
        const now = Date.now();
        const clamped = Math.max(0, Math.min(100, Math.round(percent)));
        if (now - lastProgressAt < 300 && clamped < 100) return;
        if (clamped === lastPercent && clamped < 100) return;
        lastProgressAt = now;
        lastPercent = clamped;
        this.update(id, { progress: { percent: clamped, message: this.options.logger.redact(message).slice(0, 300), at: nowIso() } });
      };

      const execution = this.options.executor[current.action]({
        task: current,
        projectPath: inputDir,
        privateKeyPath: key.path,
        qrcodePath: path.join(dir, 'qrcode.png'),
        workDir: dir,
        onProgress
      });
      const result = await this.awaitWithTimeout(id, current, execution);
      this.update(id, {
        status: 'success',
        finishedAt: nowIso(),
        result,
        error: null,
        progress: { percent: 100, message: result.message, at: nowIso() }
      });
      this.options.logger.info('微信 CI 任务完成', { taskId: id, appid: task.appid, action: task.action, size: result.size });
    } catch (error) {
      const ciError = asCiError(error);
      const message = redactText(ciError.message, [], [this.options.config.keysDir]);
      this.update(id, {
        status: 'failed',
        finishedAt: nowIso(),
        error: { code: ciError.code, message },
        progress: { percent: this.tasks.get(id)?.progress.percent || 0, message: `执行失败：${message}`, at: nowIso() }
      });
      this.options.logger.error('微信 CI 任务失败', {
        taskId: id,
        appid: task.appid,
        action: task.action,
        code: ciError.code,
        message
      });
    } finally {
      await removeKeepQrcode(dir);
      this.scheduleCleanup(id);
    }
  }

  /**
   * 超时后立即标记失败，但队列槽位要等底层 promise 结束再释放，避免并发被绕过。
   * 若底层最终成功，则修正为成功并说明超时标记；已开始的上传无法保证撤销。
   */
  private async awaitWithTimeout(id: string, task: CiTask, execution: Promise<CiTaskResult>): Promise<CiTaskResult> {
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        this.update(id, {
          status: 'failed',
          error: { code: 'E_TIMEOUT', message: `任务超过 ${this.options.config.taskTimeoutMs}ms 未完成` },
          progress: { percent: this.tasks.get(id)?.progress.percent || 0, message: '执行超时，等待底层任务结束', at: nowIso() }
        });
        this.options.logger.error('微信 CI 任务超时', { taskId: id, appid: task.appid, action: task.action });
        reject(new CiError('E_TIMEOUT', `任务超过 ${this.options.config.taskTimeoutMs}ms 未完成`, 504));
      }, this.options.config.taskTimeoutMs);
    });

    try {
      return await Promise.race([execution, timeout]);
    } catch (error) {
      if (!timedOut) throw error;
      // 保持单并发：等底层真正结束后再释放队列槽位
      const late = await execution;
      this.update(id, {
        status: 'success',
        finishedAt: nowIso(),
        result: late,
        error: null,
        progress: { percent: 100, message: late.message, at: nowIso() }
      });
      return late;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private update(id: string, patch: Partial<CiTask>): CiTask | undefined {
    const current = this.tasks.get(id);
    if (!current) return undefined;
    const next: CiTask = { ...current, ...patch, id: current.id, updatedAt: nowIso() };
    this.tasks.set(id, next);
    return next;
  }

  private scheduleCleanup(id: string): void {
    const existing = this.cleanupTimers.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.cleanupTimers.delete(id);
      const task = this.tasks.get(id);
      if (!task || !isTerminalStatus(task.status)) return;
      fs.rmSync(this.taskDir(id), { recursive: true, force: true });
      this.tasks.delete(id);
    }, this.options.config.resultTtlMs);
    timer.unref();
    this.cleanupTimers.set(id, timer);
  }

  private clearStaleTemp(): void {
    const dir = this.options.config.tmpDir;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
    }
  }

  private taskDir(id: string): string {
    if (!/^[0-9a-f]{16,32}$/i.test(id)) throw new CiError('E_TASK_NOT_FOUND', '任务 ID 不合法', 404);
    return path.join(this.options.config.tmpDir, id);
  }

  private packagePath(id: string): string {
    return path.join(this.taskDir(id), 'package.tgz');
  }
}

function clone(task: CiTask): CiTask {
  return JSON.parse(JSON.stringify(task)) as CiTask;
}

function newTaskId(): string {
  return crypto.randomBytes(10).toString('hex');
}

async function moveFile(from: string, to: string): Promise<void> {
  try {
    await fsp.rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await fsp.copyFile(from, to);
    await fsp.rm(from, { force: true });
  }
}

async function removeKeepQrcode(dir: string): Promise<void> {
  await fsp.rm(path.join(dir, 'input'), { recursive: true, force: true });
  await fsp.rm(path.join(dir, 'package.tgz'), { force: true });
}
