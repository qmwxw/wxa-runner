import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { listBaseLibs } from '@open-wxa/wxa-runner-extractor';
import { ConfigStore } from '../config/ConfigStore';
import { PathGuard } from '../workspace/PathGuard';
import { WorkspaceScanner, parseProject } from '../workspace/WorkspaceScanner';
import { PortAllocator } from '../runtime/PortAllocator';
import { ProjectRuntime } from '../runtime/ProjectRuntime';
import { BrowserHub } from '../browser/BrowserHub';
import { DEFAULT_DEVICE_ID } from '../shared/devices';
import type {
  ConsoleHealth, DiscoveredProject, LogEntry, ProjectRecord, ProjectView, ProjectRunState
} from '../shared/types';
import { now } from '../shared/types';

export interface ProjectManagerOptions {
  workspaceRoots: string[];
  dataDir: string;
  baseLibCacheDir: string;
  workerPath: string;
  browser: BrowserHub;
  portRange?: { start: number; end: number };
  adminPort?: number;
  env?: Record<string, string>;
}

export class ProjectManager {
  readonly store: ConfigStore;
  readonly guard: PathGuard;
  readonly scanner: WorkspaceScanner;
  readonly ports: PortAllocator;
  private readonly runtimes = new Map<string, ProjectRuntime>();
  private readonly events = new Map<string, EventEmitter>();
  private readonly pageCache = new Map<string, { at: number; pages: string[]; buildError?: string }>();
  private readonly setupDir: string;
  private readonly startedAt = Date.now();

  constructor(private readonly options: ProjectManagerOptions) {
    this.store = new ConfigStore(options.dataDir);
    this.guard = new PathGuard(options.workspaceRoots);
    this.scanner = new WorkspaceScanner(this.guard);
    this.ports = new PortAllocator(options.portRange || { start: 3400, end: 3419 }, [options.adminPort || 3300]);
    this.setupDir = path.join(options.dataDir, 'setups');
    fs.mkdirSync(this.setupDir, { recursive: true });
  }

  get browser(): BrowserHub {
    return this.options.browser;
  }

  async initialize(): Promise<void> {
    for (const record of this.store.list()) {
      if (record.autoStart && this.available(record).ok) {
        void this.start(record.id).catch(() => undefined);
      }
    }
  }

  list(): ProjectView[] {
    return this.store.list().map(record => this.view(record));
  }

  get(id: string): ProjectView | undefined {
    const record = this.store.get(id);
    return record ? this.view(record) : undefined;
  }

  discover(): DiscoveredProject[] {
    const found = this.scanner.scan();
    for (const project of found) {
      const existing = this.store.findByPath(project.path);
      if (existing) {
        project.added = true;
        project.id = existing.id;
      }
    }
    return found;
  }

  add(inputPath: string, name?: string): ProjectView {
    const projectRoot = this.guard.resolveProject(inputPath);
    const parsed = parseProject(projectRoot);
    const existing = this.store.findByPath(parsed.path);
    if (existing) return this.view(existing);
    const timestamp = now();
    const record: ProjectRecord = {
      id: ConfigStore.idFor(parsed.path),
      name: name?.trim() || parsed.name,
      path: parsed.path,
      projectPath: parsed.projectPath,
      miniprogramRoot: parsed.miniprogramRoot,
      appid: parsed.appid,
      device: process.env.WXA_CONSOLE_DEFAULT_DEVICE || DEFAULT_DEVICE_ID,
      env: {},
      autoStart: false,
      setupFile: null,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    this.store.add(record);
    return this.view(record);
  }

  async start(id: string): Promise<ProjectView> {
    const record = this.mustGet(id);
    const availability = this.available(record);
    if (!availability.ok) throw new Error(availability.reason);
    const existing = this.runtimes.get(id);
    if (existing && (existing.state === 'running' || existing.state === 'starting')) return this.view(record);
    if (existing) await existing.stop();
    const port = await this.ports.allocate(record.port);
    const updated = this.store.update(id, { port });
    const setupFile = updated.setupFile && fs.existsSync(updated.setupFile) ? updated.setupFile : null;
    const runtime = new ProjectRuntime({
      record: updated,
      port,
      workerPath: this.options.workerPath,
      baseLibCacheDir: this.options.baseLibCacheDir,
      setupFile,
      env: this.options.env,
      onExit: () => {
        this.emit(id, 'status', this.runtimeInfo(id));
      }
    });
    this.bindRuntime(id, runtime);
    this.runtimes.set(id, runtime);
    try {
      await runtime.start();
    } catch (error) {
      this.ports.release(port);
      throw error;
    }
    return this.view(updated);
  }

  async stop(id: string): Promise<ProjectView> {
    const record = this.mustGet(id);
    const runtime = this.runtimes.get(id);
    if (runtime) {
      await runtime.stop();
      this.ports.release(runtime.port);
    }
    await this.options.browser.closeSession(id);
    return this.view(record);
  }

  async restart(id: string): Promise<ProjectView> {
    const record = this.mustGet(id);
    await this.options.browser.closeSession(id);
    const runtime = this.runtimes.get(id);
    if (!runtime) return this.start(id);
    // 最后一次 update 后的配置要同步给 runtime，setupFile/device 等重启时才生效
    runtime.updateRecord(record);
    try {
      await runtime.restart();
    } catch {
      // restart 内部会把状态标成 failed，这里让调用方看到实际状态
    }
    return this.view(record);
  }

  async remove(id: string): Promise<void> {
    await this.stop(id);
    this.runtimes.delete(id);
    this.events.delete(id);
    this.pageCache.delete(id);
    this.store.remove(id);
  }

  update(id: string, patch: Partial<ProjectRecord>): ProjectView {
    const current = this.mustGet(id);
    const next: Partial<ProjectRecord> = { ...patch };
    if (patch.path || patch.projectPath) {
      const projectRoot = this.guard.resolveProject(patch.path || current.path);
      const parsed = parseProject(projectRoot);
      next.path = parsed.path;
      next.projectPath = parsed.projectPath;
      next.miniprogramRoot = parsed.miniprogramRoot;
      next.appid = parsed.appid;
    }
    if (patch.device !== undefined && !patch.device) next.device = current.device;
    if (patch.env !== undefined) {
      next.env = Object.fromEntries(
        Object.entries(patch.env).filter(([key, value]) => key.startsWith('WXA_') && typeof value === 'string')
      ) as Record<string, string>;
    }
    const record = this.store.update(id, next);
    const runtime = this.runtimes.get(id);
    const needsRestart = runtime && (patch.device !== undefined || patch.path !== undefined || patch.baseLibVersion !== undefined || patch.setupFile !== undefined || patch.env !== undefined);
    if (needsRestart) void this.restart(id).catch(() => undefined);
    return this.view(record);
  }

  /** 读取项目自带或后台生成的 setup；后台生成的优先 */
  readSetup(id: string): { source: string; generated: boolean } {
    const record = this.mustGet(id);
    if (record.setupFile && fs.existsSync(record.setupFile)) {
      return { source: fs.readFileSync(record.setupFile, 'utf8'), generated: true };
    }
    for (const name of ['wxa.setup.ts', 'wxa.setup.js', 'wxa.setup.mjs']) {
      const file = path.join(record.path, name);
      if (fs.existsSync(file)) return { source: fs.readFileSync(file, 'utf8'), generated: false };
    }
    return { source: '', generated: false };
  }

  /** 写入后台生成的 setup 覆盖文件；工作区保持只读 */
  writeSetup(id: string, source: string): ProjectView {
    this.mustGet(id);
    const file = path.join(this.setupDir, `${id}.js`);
    fs.writeFileSync(file, source, { mode: 0o600 });
    const updated = this.store.update(id, { setupFile: file });
    const runtime = this.runtimes.get(id);
    if (runtime) void this.restart(id).catch(() => undefined);
    return this.view(updated);
  }

  clearSetup(id: string): ProjectView {
    const record = this.mustGet(id);
    if (record.setupFile) fs.rmSync(record.setupFile, { force: true });
    const updated = this.store.update(id, { setupFile: null });
    const runtime = this.runtimes.get(id);
    if (runtime) void this.restart(id).catch(() => undefined);
    return this.view(updated);
  }

  logs(id: string): LogEntry[] {
    return this.runtimes.get(id)?.logs.slice(-500) || [];
  }

  runtimeInfo(id: string): ReturnType<ProjectRuntime['info']> {
    const runtime = this.runtimes.get(id);
    return runtime?.info() || {
      state: 'stopped' as ProjectRunState,
      url: null,
      port: this.store.get(id)?.port ?? null,
      pid: null,
      startedAt: null,
      lastBuild: null,
      lastError: null,
      baseLibVersion: null,
      restarts: 0
    };
  }

  async pages(id: string): Promise<string[]> {
    const cached = this.pageCache.get(id);
    if (cached && Date.now() - cached.at < 2000) return cached.pages;
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.state !== 'running') return [];
    try {
      const response = await fetch(`http://127.0.0.1:${runtime.port}/__wxa__/app-info.json`, { signal: AbortSignal.timeout(5000) });
      const info = (await response.json()) as { pages?: string[]; buildError?: string };
      const pages = Array.isArray(info.pages) ? info.pages : [];
      this.pageCache.set(id, { at: Date.now(), pages, buildError: info.buildError });
      return pages;
    } catch {
      return cached?.pages || [];
    }
  }

  previewPath(id: string): { port: number | null; path: string } {
    const record = this.mustGet(id);
    const runtime = this.runtimes.get(id);
    return { port: runtime?.port ?? record.port ?? null, path: '/' };
  }

  subscribe(id: string, listener: (event: { type: string; data: unknown }) => void): () => void {
    const emitter = this.eventsFor(id);
    const handler = (data: unknown) => listener({ type: 'project', data });
    emitter.on('event', handler);
    return () => emitter.off('event', handler);
  }

  async health(): Promise<ConsoleHealth> {
    const browser = await this.options.browser.health();
    let baseLib: { available: boolean; versions: string[]; error?: string } = { available: false, versions: [] };
    try {
      const libs = listBaseLibs();
      baseLib = { available: libs.some(lib => lib.compatible), versions: libs.map(lib => lib.version) };
    } catch (error) {
      baseLib = { available: false, versions: [], error: (error as Error).message };
    }
    const projects = this.list();
    return {
      ok: true,
      version: process.env.WXA_CONSOLE_VERSION || '0.1.0',
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
      projects: projects.length,
      running: projects.filter(project => project.state === 'running').length,
      browser,
      baseLib
    };
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.runtimes.values()].map(runtime => runtime.stop()));
    for (const runtime of this.runtimes.values()) this.ports.release(runtime.port);
    this.runtimes.clear();
    await this.options.browser.closeAll();
  }

  private view(record: ProjectRecord): ProjectView {
    const availability = this.available(record);
    const runtime = this.runtimes.get(record.id);
    return {
      ...record,
      ...(runtime?.info() || {
        state: 'stopped' as ProjectRunState,
        url: null,
        port: record.port ?? null,
        pid: null,
        startedAt: null,
        lastBuild: null,
        lastError: null,
        baseLibVersion: null,
        restarts: 0
      }),
      env: { ...record.env },
      available: availability.ok,
      unavailableReason: availability.reason,
      pages: this.pageCache.get(record.id)?.pages || []
    };
  }

  private available(record: ProjectRecord): { ok: boolean; reason?: string } {
    if (!fs.existsSync(record.path)) return { ok: false, reason: `项目目录不存在：${record.path}` };
    if (!fs.existsSync(path.join(record.path, 'project.config.json'))) return { ok: false, reason: '缺少 project.config.json' };
    if (!fs.existsSync(record.projectPath)) return { ok: false, reason: `小程序目录不存在：${record.projectPath}` };
    if (!fs.existsSync(path.join(record.projectPath, 'app.json'))) return { ok: false, reason: '缺少 app.json' };
    return { ok: true };
  }

  private mustGet(id: string): ProjectRecord {
    const record = this.store.get(id);
    if (!record) throw new Error(`项目不存在：${id}`);
    return record;
  }

  private bindRuntime(id: string, runtime: ProjectRuntime): void {
    const forward = (type: string) => (data: unknown) => this.emit(id, type, data);
    runtime.on('status', info => {
      if (info.state !== 'running') void this.options.browser.closeSession(id);
      this.emit(id, 'status', info);
    });
    runtime.on('build', forward('build'));
    runtime.on('log', forward('log'));
    runtime.on('ready', forward('status'));
    runtime.on('start-failed', forward('error'));
  }

  private emit(id: string, type: string, data: unknown): void {
    this.eventsFor(id).emit('event', { type, data, at: now() });
  }

  private eventsFor(id: string): EventEmitter {
    let emitter = this.events.get(id);
    if (!emitter) {
      emitter = new EventEmitter();
      emitter.setMaxListeners(50);
      this.events.set(id, emitter);
    }
    return emitter;
  }
}