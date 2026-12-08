import { ChildProcess, fork } from 'child_process';
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import type {
  BuildResult, LogEntry, ParentMessage, ProjectRecord, ProjectRunState, ProjectRuntimeInfo,
  ProjectWorkerConfig, WorkerMessage
} from '../shared/types';
import { now } from '../shared/types';

export interface ProjectRuntimeOptions {
  record: ProjectRecord;
  port: number;
  workerPath: string;
  baseLibCacheDir: string;
  setupFile?: string | null;
  env?: Record<string, string>;
  onExit?: (runtime: ProjectRuntime) => void;
}

/**
 * 一个项目的子进程生命周期。只管理自己启动的 worker 和端口，不碰其他项目或公共浏览器。
 * 异常退出时按 1s/3s/5s 退避重启，连续失败 3 次后标记 failed，等用户手动处理。
 */
export class ProjectRuntime extends EventEmitter {
  state: ProjectRunState = 'stopped';
  url: string | null = null;
  port: number;
  pid: number | null = null;
  startedAt: string | null = null;
  lastBuild: BuildResult | null = null;
  lastError: string | null = null;
  baseLibVersion: string | null = null;
  restarts = 0;
  readonly logs: LogEntry[] = [];

  private child: ChildProcess | null = null;
  private expectedStop = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private readyTimer: NodeJS.Timeout | null = null;
  private logId = 0;
  private restartFailures = 0;
  private stoppingPromise: Promise<void> | null = null;
  private options: ProjectRuntimeOptions;

  constructor(options: ProjectRuntimeOptions) {
    super();
    this.options = options;
    this.port = options.port;
  }

  get record(): ProjectRecord {
    return this.options.record;
  }

  updateRecord(record: ProjectRecord): void {
    this.options.record = record;
    // 记录里的 setupFile 可能刚新增/清除；重启前同步，否则 mock/setup 不会生效
    this.options.setupFile = record.setupFile && fs.existsSync(record.setupFile) ? record.setupFile : null;
  }

  info(): ProjectRuntimeInfo {
    return {
      state: this.state,
      url: this.url,
      port: this.port || null,
      pid: this.pid,
      startedAt: this.startedAt,
      lastBuild: this.lastBuild,
      lastError: this.lastError,
      baseLibVersion: this.baseLibVersion,
      restarts: this.restarts
    };
  }

  async start(): Promise<void> {
    if (this.state === 'running' || this.state === 'starting') return;
    this.setState('starting');
    this.lastError = null;
    this.expectedStop = false;
    const config: ProjectWorkerConfig = {
      projectId: this.options.record.id,
      projectRoot: this.options.record.path,
      port: this.port,
      host: process.env.WXA_CONSOLE_PROJECT_HOST || '0.0.0.0',
      device: this.options.record.device,
      baseLibVersion: this.options.record.baseLibVersion,
      baseLibCacheDir: this.options.baseLibCacheDir,
      setupFile: this.options.setupFile ?? null,
      env: { ...this.options.env, ...this.options.record.env }
    };
    const encoded = Buffer.from(JSON.stringify(config), 'utf8').toString('base64');
    const child = fork(this.options.workerPath, ['--config', encoded], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, WXA_CONSOLE_PROJECT_ID: this.options.record.id }
    });
    this.child = child;
    this.pid = child.pid ?? null;
    this.attach(child);

    await new Promise<void>((resolve, reject) => {
      const fail = (message: string) => {
        this.clearReadyTimer();
        reject(new Error(message));
      };
      this.once('ready', () => resolve());
      this.once('start-failed', fail);
      this.readyTimer = setTimeout(() => fail(`项目启动超时（30s），请查看项目日志`), 30000);
      this.readyTimer.unref?.();
    }).catch(error => {
      this.lastError = (error as Error).message;
      this.setState('failed');
      this.append('error', 'worker', this.lastError);
      void this.killChild();
      throw error;
    });
  }

  restart(): Promise<void> {
    return this.stop().then(() => this.start());
  }

  async stop(): Promise<void> {
    if (this.stoppingPromise) return this.stoppingPromise;
    if (!this.child) {
      this.clearRestartTimer();
      this.setState('stopped');
      return;
    }
    this.stoppingPromise = this.stopInternal().finally(() => {
      this.stoppingPromise = null;
    });
    return this.stoppingPromise;
  }

  private async stopInternal(): Promise<void> {
    this.expectedStop = true;
    this.clearRestartTimer();
    this.clearReadyTimer();
    const child = this.child;
    if (!child) return;
    this.setState('stopping');
    this.send({ type: 'stop' });
    const exited = await waitExit(child, 5000);
    if (!exited) {
      child.kill('SIGTERM');
      const terminated = await waitExit(child, 2000);
      if (!terminated) child.kill('SIGKILL');
    }
    this.child = null;
    this.pid = null;
    this.url = null;
    this.startedAt = null;
    this.setState('stopped');
    this.options.onExit?.(this);
  }

  private attach(child: ChildProcess): void {
    child.on('message', (message: WorkerMessage) => this.handleMessage(message));
    child.stdout?.on('data', chunk => this.append('log', 'worker', String(chunk).trimEnd()));
    child.stderr?.on('data', chunk => this.append('error', 'worker', String(chunk).trimEnd()));
    child.on('error', error => {
      this.lastError = error.message;
      this.append('error', 'worker', `子进程错误：${error.message}`);
    });
    child.on('exit', (code, signal) => {
      this.child = null;
      this.pid = null;
      this.clearReadyTimer();
      if (this.expectedStop || this.state === 'stopping') {
        this.url = null;
        this.startedAt = null;
        this.setState('stopped');
        return;
      }
      this.lastError = `项目进程退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`;
      this.append('error', 'worker', this.lastError);
      this.setState('failed');
      this.emit('start-failed', this.lastError);
      this.scheduleRestart();
    });
  }

  private handleMessage(message: WorkerMessage): void {
    if (!message || typeof message !== 'object') return;
    switch (message.type) {
      case 'ready':
        this.clearReadyTimer();
        this.url = message.url;
        this.port = message.port || this.port;
        this.baseLibVersion = message.baseLibVersion;
        this.startedAt = now();
        this.restartFailures = 0;
        this.setState('running');
        this.emit('ready');
        break;
      case 'build':
        this.lastBuild = message.result;
        if (!message.result.ok) this.lastError = message.result.error || '编译失败';
        this.emit('build', message.result);
        break;
      case 'log':
        this.append(message.level, message.source, message.message);
        break;
      case 'console':
        this.append(message.level === 'warn' ? 'warn' : 'error', 'browser', message.text);
        break;
      case 'error':
        this.lastError = message.message;
        this.append('error', 'worker', message.message);
        if (message.fatal) {
          this.setState('failed');
          this.emit('start-failed', message.message);
        }
        break;
      case 'pong':
        break;
    }
  }

  private scheduleRestart(): void {
    if (this.restartFailures >= 3) {
      this.append('error', 'worker', '连续启动失败 3 次，已停止自动重启；请检查项目路径、基础库和端口后手动启动');
      return;
    }
    const delay = [1000, 3000, 5000][this.restartFailures] || 5000;
    this.restartFailures++;
    this.restarts++;
    this.append('warn', 'worker', `${delay}ms 后自动重启（第 ${this.restartFailures} 次）`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.state === 'failed') void this.start().catch(() => undefined);
    }, delay);
    this.restartTimer.unref?.();
  }

  private append(level: LogEntry['level'], source: LogEntry['source'], message: string): void {
    if (!message) return;
    const entry: LogEntry = { id: ++this.logId, time: now(), level, source, message };
    this.logs.push(entry);
    if (this.logs.length > 1000) this.logs.splice(0, this.logs.length - 1000);
    this.emit('log', entry);
  }

  private setState(state: ProjectRunState): void {
    if (this.state === state) return;
    this.state = state;
    this.emit('status', this.info());
  }

  private send(message: ParentMessage): void {
    try {
      this.child?.send(message);
    } catch {
      // 子进程已经退出
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = null;
  }

  private async killChild(): Promise<void> {
    const child = this.child;
    if (!child) return;
    child.kill('SIGTERM');
    if (!(await waitExit(child, 2000))) child.kill('SIGKILL');
    this.child = null;
    this.pid = null;
  }
}

function waitExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

export function workerPathFor(distDir: string): string {
  return path.join(distDir, 'project-worker.js');
}