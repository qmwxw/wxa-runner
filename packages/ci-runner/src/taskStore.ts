import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { CiError } from './errors';
import type { Logger } from './logger';
import { CI_TASK_STATUSES, isTerminalStatus, type CiTask, type CiTaskStatus } from './protocol';
import { nowIso } from './time';

/**
 * 任务持久化：每个任务一个目录 + task.json，写入用临时文件原子替换。
 * 不使用独立数据库服务；索引在启动时扫描目录重建，任务量小且可审计。
 */
export class TaskStore {
  private readonly tasks = new Map<string, CiTask>();
  private readonly root: string;

  constructor(
    jobsDir: string,
    private readonly runnerVersion: string,
    private readonly logger?: Logger
  ) {
    this.root = path.resolve(jobsDir);
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.load();
  }

  get dir(): string {
    return this.root;
  }

  newId(): string {
    return crypto.randomBytes(10).toString('hex');
  }

  taskDir(id: string): string {
    assertTaskId(id);
    return path.join(this.root, id);
  }

  packagePath(id: string): string {
    return path.join(this.taskDir(id), 'package.tgz');
  }

  workDir(id: string): string {
    return path.join(this.taskDir(id), 'work');
  }

  qrcodePath(id: string): string {
    return path.join(this.taskDir(id), 'qrcode.png');
  }

  create(input: Omit<CiTask, 'createdAt' | 'updatedAt' | 'progress' | 'cancelRequested' | 'runnerVersion' | 'status'> & {
    status?: CiTaskStatus;
    progressMessage?: string;
  }): CiTask {
    const timestamp = nowIso();
    const task: CiTask = {
      ...input,
      status: input.status || 'pending',
      createdAt: timestamp,
      updatedAt: timestamp,
      progress: { percent: 0, message: input.progressMessage || '等待执行', at: timestamp },
      cancelRequested: false,
      runnerVersion: this.runnerVersion
    };
    if (!isValidTask(task)) throw new CiError('E_TASK_INVALID', '任务记录不合法', 500);
    fs.mkdirSync(this.taskDir(task.id), { recursive: true, mode: 0o700 });
    this.tasks.set(task.id, task);
    this.save(task);
    return clone(task);
  }

  update(id: string, patch: Partial<CiTask>): CiTask {
    const current = this.tasks.get(id);
    if (!current) throw new CiError('E_TASK_NOT_FOUND', `任务不存在：${id}`, 404);
    const next: CiTask = { ...current, ...patch, id: current.id, updatedAt: nowIso() };
    if (!isValidTask(next)) throw new CiError('E_TASK_INVALID', '任务状态更新不合法', 500);
    this.tasks.set(id, next);
    this.save(next);
    return clone(next);
  }

  progress(id: string, percent: number, message: string): CiTask {
    const current = this.tasks.get(id);
    if (!current) throw new CiError('E_TASK_NOT_FOUND', `任务不存在：${id}`, 404);
    const clamped = Math.max(0, Math.min(100, Math.round(Number.isFinite(percent) ? percent : 0)));
    return this.update(id, { progress: { percent: clamped, message: this.logger?.redact(message) || message, at: nowIso() } });
  }

  get(id: string): CiTask | undefined {
    const task = this.tasks.get(id);
    return task ? clone(task) : undefined;
  }

  list(filter: { appid?: string; action?: string; status?: string; limit?: number } = {}): CiTask[] {
    const tasks = [...this.tasks.values()]
      .filter(task => !filter.appid || task.appid === filter.appid)
      .filter(task => !filter.action || task.action === filter.action)
      .filter(task => !filter.status || task.status === filter.status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const limit = Math.max(1, Math.min(filter.limit || 50, 500));
    return tasks.slice(0, limit).map(clone);
  }

  findByIdempotency(key: string): CiTask | undefined {
    if (!key) return undefined;
    for (const task of this.tasks.values()) {
      if (task.idempotencyKey === key) return clone(task);
    }
    return undefined;
  }

  findDuplicate(input: { appid: string; action: string; version?: string; desc?: string; sha256: string }): CiTask | undefined {
    for (const task of this.tasks.values()) {
      if (task.appid !== input.appid || task.action !== input.action) continue;
      if (task.package?.sha256 !== input.sha256) continue;
      if ((task.version || '') !== (input.version || '')) continue;
      if ((task.desc || '') !== (input.desc || '')) continue;
      if (task.status === 'success' || task.status === 'running' || task.status === 'preparing' || task.status === 'pending') {
        return clone(task);
      }
    }
    return undefined;
  }

  /** 启动时恢复：运行中的任务无法安全重放，标记 interrupted；pending 有包可重新排队。 */
  recoverPending(): CiTask[] {
    const resumable: CiTask[] = [];
    for (const task of [...this.tasks.values()]) {
      if (task.status === 'running' || task.status === 'preparing') {
        const updated = this.update(task.id, {
          status: 'interrupted',
          finishedAt: nowIso(),
          error: { code: 'E_INTERRUPTED', message: '执行器重启，任务被中断；已开始的上传无法保证撤销，请重新发起' },
          progress: { percent: task.progress.percent, message: '执行器重启，任务中断', at: nowIso() }
        });
        this.logger?.warn('任务在执行器重启时中断', { taskId: updated.id, appid: updated.appid, action: updated.action });
        continue;
      }
      if (task.status === 'pending') {
        if (fs.existsSync(this.packagePath(task.id))) {
          resumable.push(clone(task));
        } else {
          this.update(task.id, {
            status: 'interrupted',
            finishedAt: nowIso(),
            error: { code: 'E_INTERRUPTED', message: '执行器重启且上传包已清理，请重新发起' }
          });
        }
      }
    }
    return resumable;
  }

  /** 终态任务保留记录和二维码，删除临时包与工作目录。 */
  cleanupArtifacts(id: string): void {
    fs.rmSync(this.packagePath(id), { force: true });
    fs.rmSync(this.workDir(id), { recursive: true, force: true });
    fs.rmSync(path.join(this.taskDir(id), 'incoming.tgz'), { force: true });
  }

  prune(historyLimit: number): void {
    const all = [...this.tasks.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const terminal = all.filter(task => isTerminalStatus(task.status));
    const keep = new Set(all.slice(0, Math.max(1, historyLimit)).map(task => task.id));
    for (const task of terminal) {
      if (keep.has(task.id)) continue;
      if (all.indexOf(task) < historyLimit) continue;
      fs.rmSync(this.taskDir(task.id), { recursive: true, force: true });
      this.tasks.delete(task.id);
    }
  }

  recoverCorruptFiles(): void {
    // load() 已经把坏文件移走；这里只保留占位，便于后续扩展迁移。
  }

  private save(task: CiTask): void {
    const dir = this.taskDir(task.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'task.json');
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, `${JSON.stringify(task, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  private load(): void {
    const entries = fs.readdirSync(this.root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const file = path.join(this.root, entry.name, 'task.json');
      if (!fs.existsSync(file)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as CiTask;
        if (!isValidTask(parsed)) throw new Error('字段不完整');
        this.tasks.set(parsed.id, parsed);
      } catch (error) {
        const backup = `${file}.corrupt-${Date.now()}`;
        try {
          fs.renameSync(file, backup);
        } catch {
          // ignore
        }
        this.logger?.warn('任务记录损坏，已隔离', { file, backup, error: (error as Error).message });
      }
    }
  }
}

function clone(task: CiTask): CiTask {
  return JSON.parse(JSON.stringify(task)) as CiTask;
}

function assertTaskId(id: string): void {
  if (!/^[0-9a-f]{16,32}$/i.test(id)) throw new CiError('E_TASK_NOT_FOUND', '任务 ID 不合法', 404);
}

function isValidTask(task: CiTask): boolean {
  return Boolean(
    task &&
      typeof task.id === 'string' &&
      /^[0-9a-f]{16,32}$/i.test(task.id) &&
      typeof task.appid === 'string' &&
      (task.action === 'preview' || task.action === 'upload') &&
      CI_TASK_STATUSES.includes(task.status) &&
      typeof task.createdAt === 'string' &&
      typeof task.updatedAt === 'string' &&
      task.progress &&
      typeof task.progress.percent === 'number'
  );
}
