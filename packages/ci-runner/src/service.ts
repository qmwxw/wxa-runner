import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { extractArchive, sha256File, type ArchiveLimits } from './archive';
import type { CiRunnerConfig } from './config';
import { CiError, asCiError, conflict } from './errors';
import type { CiExecutor } from './executor';
import type { KeyStore } from './keys';
import type { Logger } from './logger';
import { assertPackageTreeIsClean, assertProjectAppId, readProjectConfig } from './packaging';
import { TaskQueue } from './queue';
import {
  isTerminalStatus,
  type CiAction,
  type CiCancelResponse,
  type CiDiskStatus,
  type CiKeyStatus,
  type CiRunnerStatus,
  type CiTask,
  type CiTaskResult
} from './protocol';
import { redactText, sanitizeActor, sanitizeDesc, sanitizeVersion, sha256Text } from './security';
import type { TaskStore } from './taskStore';
import { nowIso } from './time';

export interface CiServiceOptions {
  config: CiRunnerConfig;
  store: TaskStore;
  keys: KeyStore;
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
  idempotencyKey?: string | null;
  requestHash?: string | null;
  actor?: string | null;
  force?: boolean;
}

export interface SubmitTaskResult {
  task: CiTask;
  deduplicated: boolean;
}

export interface SubmitTaskOptions {
  appid: string;
  action: CiAction;
  version?: string;
  desc?: string;
  sha256: string;
  files?: number;
  idempotencyKey?: string | null;
  actor?: string | null;
  force?: boolean;
}

export function buildRequestHash(input: { appid: string; action: CiAction; version?: string; desc?: string; sha256: string }): string {
  return sha256Text(JSON.stringify({
    appid: input.appid.toLowerCase(),
    action: input.action,
    version: input.version || '',
    desc: input.desc || '',
    sha256: input.sha256
  }));
}

export class CiService {
  private readonly queue: TaskQueue;
  private readonly startedAt = Date.now();
  private closed = false;

  constructor(private readonly options: CiServiceOptions) {
    this.queue = new TaskQueue(options.config.concurrency, id => this.run(id), options.logger);
  }

  start(): void {
    const pending = this.options.store.recoverPending();
    for (const task of pending) this.queue.push(task.id);
    this.options.logger.info('微信 CI 执行器已启动', {
      version: this.options.config.version,
      concurrency: this.options.config.concurrency,
      uploadEnabled: this.options.config.allowReal,
      allowedAppids: this.options.config.allowedAppids,
      recoveredTasks: pending.length
    });
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.queue.close();
  }

  /** 进程退出前把未完成任务标成 interrupted，下次启动不会误以为还在运行。 */
  markRunningInterrupted(note = '执行器正在退出；已开始的上传无法保证撤销，请稍后查询微信侧结果或重新发起'): void {
    for (const task of this.options.store.list({ limit: 500 })) {
      if (task.status === 'running' || task.status === 'preparing') {
        try {
          this.options.store.update(task.id, {
            status: 'interrupted',
            finishedAt: nowIso(),
            error: { code: 'E_INTERRUPTED', message: note },
            progress: { percent: task.progress.percent, message: '执行器退出，任务中断', at: nowIso() }
          });
        } catch {
          // ignore
        }
      }
    }
  }

  async status(appid?: string): Promise<CiRunnerStatus> {
    let key: CiKeyStatus | undefined;
    if (appid) key = this.options.keys.status(appid);
    return {
      ok: true,
      service: 'wechat-ci-runner',
      version: this.options.config.version,
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
      uploadEnabled: this.options.config.allowReal,
      queue: this.queueStatus(),
      disk: await this.diskStatus(),
      ...(key ? { key } : {})
    };
  }

  queueStatus(): { concurrency: number; pending: number; running: number } {
    return {
      concurrency: this.options.config.concurrency,
      pending: this.queue.pendingCount,
      running: this.queue.runningCount
    };
  }

  async diskStatus(packageBytes = 0): Promise<CiDiskStatus> {
    const required = Math.max(this.options.config.minFreeDiskBytes, packageBytes * 2);
    try {
      const stat = await fsp.statfs(this.options.store.dir);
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
      throw new CiError('E_CI_DISABLED', '远程真实上传未启用：管理员需要在执行器设置 CI_ALLOW_REAL=1，并配置私钥', 403);
    }
    const appid = String(input.appid || '').trim();
    if (input.action !== 'preview' && input.action !== 'upload') throw new CiError('E_ACTION_INVALID', `不支持的操作：${input.action}`, 400);
    const version = input.version ? sanitizeVersion(input.version) : undefined;
    const desc = input.desc ? sanitizeDesc(input.desc) : undefined;
    if (input.action === 'upload' && (!version || !desc)) throw new CiError('E_BAD_REQUEST', '上传开发版本需要 version 和 desc', 400);
    // 先校验密钥存在与 AppID 白名单，避免接收完整个包才失败
    const key = this.options.keys.require(appid);

    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(input.packagePath);
    } catch {
      throw new CiError('E_PACKAGE_MISSING', '上传包不存在', 400);
    }
    if (!stat.isFile()) throw new CiError('E_PACKAGE_INVALID', '上传包必须是普通文件', 400);
    if (stat.size <= 0) throw new CiError('E_PACKAGE_INVALID', '上传包为空', 400);
    if (stat.size > this.options.config.maxPackageBytes) {
      throw new CiError('E_PACKAGE_TOO_LARGE', `上传包超过上限：${stat.size} 字节`, 413);
    }
    const actualSha = await sha256File(input.packagePath);
    if (input.sha256 && input.sha256.toLowerCase() !== actualSha) {
      throw new CiError('E_PACKAGE_HASH_MISMATCH', '上传包 SHA-256 与声明不一致', 400);
    }
    const disk = await this.diskStatus(stat.size);
    if (!disk.ok) {
      throw new CiError('E_DISK_FULL', `磁盘剩余空间不足：需要 ${disk.requiredBytes} 字节`, 507);
    }

    const requestHash = input.requestHash || buildRequestHash({ appid, action: input.action, version, desc, sha256: actualSha });
    if (input.idempotencyKey) {
      const existing = this.options.store.findByIdempotency(input.idempotencyKey);
      if (existing) {
        if (existing.requestHash && existing.requestHash !== requestHash) {
          throw conflict('同一个幂等键对应了不同的上传内容', 'E_IDEMPOTENCY_MISMATCH');
        }
        return { task: existing, deduplicated: true };
      }
    }

    const duplicate = this.options.store.findDuplicate({ appid, action: input.action, version, desc, sha256: actualSha });
    if (duplicate) {
      if (!isTerminalStatus(duplicate.status) || !input.force) {
        if (!isTerminalStatus(duplicate.status)) {
          throw conflict(`相同 AppID 的同类任务正在执行：${duplicate.id}`, 'E_TASK_IN_PROGRESS');
        }
        return { task: duplicate, deduplicated: true };
      }
    }

    const id = this.options.store.newId();
    const task = this.options.store.create({
      id,
      appid,
      action: input.action,
      status: 'pending',
      version,
      desc,
      package: { sha256: actualSha, bytes: stat.size, files: input.files || 0, miniprogramRoot: '' },
      idempotencyKey: input.idempotencyKey || null,
      requestHash,
      actor: sanitizeActor(input.actor),
      progressMessage: '已接收上传包，等待执行'
    });
    const target = this.options.store.packagePath(id);
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await moveFile(input.packagePath, target);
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
    return { task, deduplicated: false };
  }

  get(id: string): CiTask | undefined {
    return this.options.store.get(id);
  }

  list(filter: { appid?: string; action?: string; status?: string; limit?: number } = {}): CiTask[] {
    return this.options.store.list(filter);
  }

  cancel(id: string): CiCancelResponse {
    const task = this.options.store.get(id);
    if (!task) throw new CiError('E_TASK_NOT_FOUND', `任务不存在：${id}`, 404);
    if (isTerminalStatus(task.status)) {
      return { task, message: `任务已经结束（${task.status}），不能取消` };
    }
    if (task.status === 'pending') {
      this.queue.remove(id);
      const next = this.options.store.update(id, {
        status: 'cancelled',
        finishedAt: nowIso(),
        progress: { percent: task.progress.percent, message: '已取消，尚未开始执行', at: nowIso() },
        note: '任务在开始执行前被取消'
      });
      this.options.store.cleanupArtifacts(id);
      return { task: next, message: '已取消；任务尚未开始，没有向微信服务器发送任何内容' };
    }
    const next = this.options.store.update(id, {
      cancelRequested: true,
      note: '收到取消请求，但任务已经开始；无法保证撤销已经发起的微信上传，最终以实际结果为准'
    });
    this.options.logger.warn('任务开始后收到取消请求，无法保证撤销', { taskId: id, appid: task.appid, action: task.action });
    return { task: next, message: '取消请求已记录；已经开始的上传无法保证撤销，请以最终状态为准' };
  }

  qrcodePath(id: string): string | undefined {
    const task = this.options.store.get(id);
    if (!task || !task.result?.qrcode) return undefined;
    const file = this.options.store.qrcodePath(id);
    return fs.existsSync(file) ? file : undefined;
  }

  private async run(id: string): Promise<void> {
    let task = this.options.store.get(id);
    if (!task || task.status !== 'pending') return;
    const workDir = this.options.store.workDir(id);
    await fsp.rm(workDir, { recursive: true, force: true });
    await fsp.mkdir(workDir, { recursive: true, mode: 0o700 });

    try {
      task = this.options.store.update(id, {
        status: 'preparing',
        startedAt: nowIso(),
        progress: { percent: 2, message: '解包并校验上传产物', at: nowIso() }
      });
      const inputDir = path.join(workDir, 'input');
      const extracted = await extractArchive(this.options.store.packagePath(id), inputDir, this.options.limits);
      await assertPackageTreeIsClean(inputDir);
      const manifest = readProjectConfig(inputDir);
      assertProjectAppId(manifest, task.appid);
      task = this.options.store.update(id, {
        status: 'running',
        package: task.package ? { ...task.package, files: extracted.files, miniprogramRoot: manifest.miniprogramRoot } : task.package,
        progress: { percent: 5, message: '正在调用微信官方 miniprogram-ci', at: nowIso() }
      });

      const key = this.options.keys.require(task.appid);
      let lastProgressAt = 0;
      let lastPercent = -1;
      const onProgress = (percent: number, message: string): void => {
        const now = Date.now();
        const clamped = Math.max(0, Math.min(100, Math.round(percent)));
        if (now - lastProgressAt < 300 && clamped < 100) return;
        if (clamped === lastPercent && clamped < 100) return;
        lastProgressAt = now;
        lastPercent = clamped;
        try {
          this.options.store.progress(id, clamped, message);
        } catch {
          // 任务被清理时忽略进度写入失败
        }
      };

      const execPromise = this.options.executor[task.action]({
        task,
        projectPath: inputDir,
        privateKeyPath: key.path,
        qrcodePath: this.options.store.qrcodePath(id),
        onProgress,
        isCancelRequested: () => Boolean(this.options.store.get(id)?.cancelRequested)
      });
      const result = await this.awaitWithTimeout(id, task, execPromise);
      const latest = this.options.store.get(id);
      const note = latest?.cancelRequested
        ? '取消请求在任务开始后到达，已开始的上传无法保证撤销；本次执行实际完成，以微信侧结果为准'
        : latest?.note || null;
      this.options.store.update(id, {
        status: 'success',
        finishedAt: nowIso(),
        result,
        error: null,
        note,
        progress: { percent: 100, message: result.message, at: nowIso() }
      });
      this.options.logger.info('微信 CI 任务完成', { taskId: id, appid: task.appid, action: task.action, size: result.size });
    } catch (error) {
      const ciError = asCiError(error);
      const message = redactText(ciError.message, [], [this.options.config.keysDir]);
      const latest = this.options.store.get(id);
      const note = latest?.cancelRequested
        ? '取消请求到达时任务已经开始，无法保证撤销；最终执行失败/超时'
        : latest?.note || null;
      try {
        this.options.store.update(id, {
          status: 'failed',
          finishedAt: nowIso(),
          error: { code: ciError.code, message },
          note,
          progress: { percent: latest?.progress.percent || 0, message: `执行失败：${message}`, at: nowIso() }
        });
      } catch {
        // 任务目录可能已损坏；保持服务继续运行
      }
      this.options.logger.error('微信 CI 任务失败', { taskId: id, appid: task?.appid, action: task?.action, code: ciError.code, message });
    } finally {
      this.options.store.cleanupArtifacts(id);
      this.options.store.prune(this.options.config.historyLimit);
    }
  }

  /**
   * 超时后立刻把任务标记为 failed，但队列槽位要等底层 promise 结束再释放，
   * 避免并发 1 的约束被绕过。若底层最终成功，会把状态修正为 success 并说明超时标记。
   */
  private async awaitWithTimeout(id: string, task: CiTask, execPromise: Promise<CiTaskResult>): Promise<CiTaskResult> {
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    let settled = false;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          this.options.store.update(id, {
            status: 'failed',
            error: { code: 'E_TIMEOUT', message: `任务超过 ${this.options.config.taskTimeoutMs}ms 未完成` },
            note: '执行超时；已经开始的微信上传可能仍在继续，无法保证撤销',
            progress: { percent: this.options.store.get(id)?.progress.percent || 0, message: '执行超时，等待底层任务结束', at: nowIso() }
          });
        } catch {
          // ignore
        }
        this.options.logger.error('微信 CI 任务超时', { taskId: id, appid: task.appid, action: task.action });
        if (!settled) reject(new CiError('E_TIMEOUT', `任务超过 ${this.options.config.taskTimeoutMs}ms 未完成`, 504));
      }, this.options.config.taskTimeoutMs);
    });

    try {
      const result = await Promise.race([execPromise, timeout]);
      settled = true;
      return result;
    } catch (error) {
      settled = true;
      if (!timedOut) throw error;
      // 保持队列串行：等底层 promise 真正结束，再决定最终状态
      const late = await execPromise;
      this.options.store.update(id, {
        status: 'success',
        finishedAt: nowIso(),
        result: late,
        error: null,
        note: '已超过超时阈值并短暂标记失败，但底层微信上传最终成功；请以微信侧结果为准',
        progress: { percent: 100, message: late.message, at: nowIso() }
      });
      return late;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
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
