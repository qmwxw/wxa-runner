/** NAS 与腾讯云执行器共用的协议定义；双方都从这里取类型，避免接口漂移。 */

export const CI_SERVICE_NAME = 'wechat-ci-runner';
export const CI_API_PREFIX = '/api/v1';
export const CI_DEFAULT_PORT = 8310;
export const CI_HEALTH_PATH = '/health';
export const CI_IDEMPOTENCY_HEADER = 'idempotency-key';
export const CI_OPERATOR_HEADER = 'x-wxa-operator';
export const CI_SHA256_HEADER = 'x-content-sha256';

export const CI_TASK_STATUSES = [
  'pending',
  'preparing',
  'running',
  'success',
  'failed',
  'cancelled',
  'interrupted'
] as const;

export type CiTaskStatus = (typeof CI_TASK_STATUSES)[number];
export type CiAction = 'preview' | 'upload';

export const CI_TERMINAL_STATUSES: ReadonlySet<CiTaskStatus> = new Set([
  'success',
  'failed',
  'cancelled',
  'interrupted'
]);

export function isTerminalStatus(status: CiTaskStatus): boolean {
  return CI_TERMINAL_STATUSES.has(status);
}

export interface CiTaskProgress {
  percent: number;
  message: string;
  at: string;
}

export interface CiTaskError {
  code: string;
  message: string;
}

export interface CiPackageInfo {
  sha256: string;
  bytes: number;
  files: number;
  miniprogramRoot: string;
}

export interface CiSubPackageInfo {
  name: string;
  size: number;
}

export interface CiPluginInfo {
  pluginProviderAppid: string;
  version: string;
  size: number;
}

export interface CiTaskResult {
  /** 预览任务是否生成了二维码图片；图片通过 /tasks/:id/qrcode 获取 */
  qrcode: boolean;
  size?: number;
  subPackageInfo?: CiSubPackageInfo[];
  pluginInfo?: CiPluginInfo[];
  message: string;
}

/** 持久化到磁盘的任务记录，绝不包含私钥、Token 或私钥路径。 */
export interface CiTask {
  id: string;
  appid: string;
  action: CiAction;
  status: CiTaskStatus;
  version?: string;
  desc?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  progress: CiTaskProgress;
  error?: CiTaskError | null;
  result?: CiTaskResult | null;
  package?: CiPackageInfo | null;
  cancelRequested: boolean;
  note?: string | null;
  idempotencyKey?: string | null;
  requestHash?: string | null;
  runnerVersion: string;
  /** 发起方标识，只用于审计，不参与鉴权 */
  actor?: string | null;
}

export interface CiKeyStatus {
  appid: string;
  keyConfigured: boolean;
  keyFingerprint: string | null;
  /** 是否在 CI_ALLOWED_APPIDS 白名单内；白名单为空时，有私钥即视为允许 */
  allowed: boolean;
  keyError?: string;
}

export interface CiQueueStatus {
  concurrency: number;
  pending: number;
  running: number;
}

export interface CiDiskStatus {
  ok: boolean;
  freeBytes: number;
  requiredBytes: number;
}

export interface CiRunnerStatus {
  ok: boolean;
  service: typeof CI_SERVICE_NAME;
  version: string;
  uptimeSeconds: number;
  uploadEnabled: boolean;
  queue: CiQueueStatus;
  disk: CiDiskStatus;
  key?: CiKeyStatus;
}

export interface CiHealthResponse {
  ok: boolean;
  service: typeof CI_SERVICE_NAME;
  version: string;
  uptimeSeconds: number;
}

export interface CiTaskListResponse {
  tasks: CiTask[];
  total: number;
}

export interface CiTaskResponse {
  task: CiTask;
  /** 命中幂等键或重复上传防护时返回已有任务 */
  deduplicated?: boolean;
}

export interface CiCancelResponse {
  task: CiTask;
  message: string;
}

/** 提交任务时随包传输的元数据（通过 query string，UTF-8 安全编码）。 */
export interface CiSubmitMetadata {
  appid: string;
  action: CiAction;
  version?: string;
  desc?: string;
  force?: boolean;
}

export interface CiTaskQuery {
  appid?: string;
  action?: CiAction;
  status?: CiTaskStatus;
  limit?: number;
}

export const CI_KEYS_DIR_NAME = 'keys';
export const CI_JOBS_DIR_NAME = 'jobs';
export const CI_DATA_DIR_NAME = 'data';
export const CI_LOGS_DIR_NAME = 'logs';
