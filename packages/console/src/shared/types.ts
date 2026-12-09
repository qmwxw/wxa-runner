/** 管理后台与项目 worker 共用的数据结构 */

export type ProjectRunState = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed';

export interface DevicePreset {
  id: string;
  name: string;
  model: string;
  screenWidth: number;
  screenHeight: number;
  pixelRatio: number;
  statusBarHeight: number;
  safeAreaBottom: number;
  system: string;
  platform: string;
}

/** 持久化的项目配置，不包含运行状态 */
export interface ProjectRecord {
  id: string;
  name: string;
  /** 项目根目录（project.config.json 所在目录）的绝对路径 */
  path: string;
  /** 小程序代码根目录（miniprogramRoot）的绝对路径 */
  projectPath: string;
  miniprogramRoot: string;
  appid: string;
  /** 固定端口；不填时由 PortAllocator 分配并写回 */
  port?: number;
  device: string;
  baseLibVersion?: string;
  /** 管理后台生成的 setup 覆盖文件（位于数据目录，不在只读工作区里） */
  setupFile?: string | null;
  env: Record<string, string>;
  autoStart: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BuildResult {
  ok: boolean;
  pages: number;
  components: number;
  durationMs: number;
  error?: string;
  /** 是否是启动时的首轮编译 */
  initial: boolean;
  at: string;
}

export interface LogEntry {
  id: number;
  time: string;
  level: 'log' | 'warn' | 'error' | 'system';
  source: 'server' | 'browser' | 'worker';
  message: string;
}

export interface ProjectRuntimeInfo {
  state: ProjectRunState;
  url: string | null;
  port: number | null;
  pid: number | null;
  startedAt: string | null;
  lastBuild: BuildResult | null;
  lastError: string | null;
  baseLibVersion: string | null;
  restarts: number;
}

export interface ProjectView extends Omit<ProjectRecord, 'baseLibVersion' | 'port'>, ProjectRuntimeInfo {
  available: boolean;
  unavailableReason?: string;
  pages: string[];
}

export interface DiscoveredProject {
  path: string;
  projectPath: string;
  name: string;
  appid: string;
  miniprogramRoot: string;
  added: boolean;
  id?: string;
}

export type CiApproval = 'pending' | 'approved' | 'revoked';
export type CiKeyState = 'missing' | 'detected' | 'pending' | 'synced' | 'mismatch' | 'error';

export interface CiProjectStatus {
  projectId: string;
  name: string;
  path: string;
  appid: string;
  approval: CiApproval;
  approvedAt: string | null;
  approvedBy: string | null;
  localKey: {
    detected: boolean;
    path: string | null;
    sha256: string | null;
    short: string | null;
    error: string | null;
  };
  remoteAuthorization: {
    allowed: boolean | null;
    revision: number | null;
    checkedAt: string | null;
  };
  remoteKey: {
    configured: boolean | null;
    sha256: string | null;
    short: string | null;
    error: string | null;
  };
  keyState: CiKeyState;
  keyMatch: boolean | null;
  lastSyncAt: string | null;
  lastError: string | null;
  messages: string[];
}

export interface CiRemoteState {
  url: string | null;
  configured: boolean;
  reachable: boolean | null;
  allowlistRevision: number | null;
  allowlistCount: number | null;
  lastSyncAt: string | null;
  lastError: string | null;
  nextRetryAt: string | null;
  attempts: number;
}

export interface CiDashboard {
  autoSync: boolean;
  remote: CiRemoteState;
  projects: CiProjectStatus[];
  candidates: Array<{
    path: string;
    name: string;
    appid: string;
    added: boolean;
    projectId?: string;
  }>;
  updatedAt: string;
}

export interface ConsoleHealth {
  ok: boolean;
  version: string;
  uptimeSeconds: number;
  projects: number;
  running: number;
  browser: BrowserHealth;
  baseLib: { available: boolean; versions: string[]; error?: string };
}

export interface BrowserHealth {
  ok: boolean;
  endpoint: string | null;
  browser?: string;
  error?: string;
}

export interface NetworkRecord {
  id: number;
  time: string;
  method: string;
  url: string;
  status?: number;
  resourceType?: string;
  failed?: string;
}

export interface DebugState {
  sessionId: string;
  projectId: string;
  url: string;
  title: string;
  pagePath?: string | null;
  pageQuery?: Record<string, string>;
  pageData?: unknown;
  errors?: unknown[];
  console: LogEntry[];
  network: NetworkRecord[];
}

export type TestStepAction =
  | 'navigate' | 'waitForPage' | 'click' | 'fill' | 'press' | 'evaluate'
  | 'waitFor' | 'assertText' | 'assertExpression' | 'assertNoErrors'
  | 'screenshot' | 'wait' | 'callPageMethod';

export interface TestStep {
  action: TestStepAction;
  /** 说明，出报告时展示 */
  description?: string;
  path?: string;
  query?: Record<string, string>;
  selector?: string;
  value?: string;
  key?: string;
  script?: string;
  expression?: string;
  text?: string;
  /** 默认 miniProgram（渲染层）；host 表示宿主页面 */
  target?: 'miniProgram' | 'host';
  timeout?: number;
  /** screenshot 的文件名（不含扩展名） */
  name?: string;
  method?: string;
  args?: unknown[];
}

export interface TestScenario {
  name: string;
  description?: string;
  appid?: string;
  steps: TestStep[];
  /** 默认 true：失败后停止后续步骤 */
  stopOnFailure?: boolean;
}

export interface TestStepResult {
  index: number;
  action: TestStepAction;
  description?: string;
  ok: boolean;
  durationMs: number;
  error?: string;
  screenshot?: string;
}

export interface TestReport {
  id: string;
  projectId: string;
  projectName: string;
  scenario: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  ok: boolean;
  steps: TestStepResult[];
  consoleErrors: LogEntry[];
  networkFailures: NetworkRecord[];
  pagePath?: string | null;
  screenshot?: string;
  error?: string;
}

export interface MockConfig {
  /** setup 里的 network.routes，键是 "METHOD pattern" */
  routes: Record<string, unknown>;
  /** setup 里的 mock，键是 wx API 名 */
  apis: Record<string, unknown>;
  storage: Record<string, unknown>;
  setupSource?: string;
}

/** worker 通过 IPC 发给主进程的消息 */
export type WorkerMessage =
  | { type: 'ready'; url: string; port: number; baseLibVersion: string; pid: number }
  | { type: 'build'; result: BuildResult }
  | { type: 'log'; level: LogEntry['level']; source: LogEntry['source']; message: string }
  | { type: 'console'; level: 'warn' | 'error'; text: string }
  | { type: 'pong' }
  | { type: 'error'; message: string; fatal?: boolean };

export type ParentMessage = { type: 'stop' } | { type: 'ping' };

export interface ProjectWorkerConfig {
  projectId: string;
  /** project.config.json 所在的项目根目录 */
  projectRoot: string;
  port: number;
  host: string;
  device: string;
  baseLibVersion?: string;
  baseLibCacheDir: string;
  setupFile?: string | null;
  env: Record<string, string>;
}

export function now(): string {
  return new Date().toISOString();
}