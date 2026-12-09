/** NAS 与腾讯云执行器共用的协议定义；双方都从这里取类型，避免接口漂移。 */

export const CI_SERVICE_NAME = 'wechat-ci-runner';
export const CI_API_PREFIX = '/api/v1';
export const CI_DEFAULT_PORT = 8310;
export const CI_HEALTH_PATH = '/health';
export const CI_OPERATOR_HEADER = 'x-wxa-operator';
export const CI_SHA256_HEADER = 'x-content-sha256';

export const CI_TASK_STATUSES = ['pending', 'running', 'success', 'failed', 'interrupted'] as const;

export type CiTaskStatus = (typeof CI_TASK_STATUSES)[number];
export type CiAction = 'preview' | 'upload';

export const CI_TERMINAL_STATUSES: ReadonlySet<CiTaskStatus> = new Set(['success', 'failed', 'interrupted']);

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

/** 执行器内存中的任务记录，不写盘；容器重启后由 NAS 标记为中断/未知。 */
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
  runnerVersion: string;
  /** 发起方标识，只用于日志审计，不参与鉴权 */
  actor?: string | null;
}

export interface CiKeyStatus {
  appid: string;
  keyConfigured: boolean;
  /** 12 位展示指纹，不用于一致性校验 */
  keyFingerprint: string | null;
  /** 完整 SHA-256，用于 NAS 与执行器核对；不是秘密 */
  keySha256: string | null;
  /** 是否在动态白名单内；真实执行时配置层要求白名单非空 */
  allowed: boolean;
  keyError?: string;
}

export interface CiKeyInstallResponse {
  ok: true;
  key: CiKeyStatus;
}

export interface CiKeyDeleteResponse {
  ok: true;
  appid: string;
  keyRemoved: boolean;
  keySha256: string | null;
}

export interface CiAllowlistSnapshot {
  appids: string[];
  revision: number;
  updatedAt: string;
  updatedBy: string | null;
  source: 'file' | 'env';
}

export interface CiAllowlistResponse {
  ok: true;
  allowlist: CiAllowlistSnapshot;
}

export interface CiAllowlistUpdateResponse extends CiAllowlistResponse {
  appid: string;
  changed: boolean;
}

export interface CiQueueStatus {
  concurrency: 1;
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

export interface CiTaskResponse {
  task: CiTask;
  /** 命中相同内容防护时返回已有任务 */
  deduplicated?: boolean;
}

export interface CiSubmitMetadata {
  appid: string;
  action: CiAction;
  version?: string;
  desc?: string;
  force?: boolean;
}
