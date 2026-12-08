import fs from 'fs';
import path from 'path';
import { CI_DEFAULT_PORT, CI_SERVICE_NAME } from './protocol';
import { isValidAppId } from './security';

export interface CiRunnerConfig {
  service: typeof CI_SERVICE_NAME;
  version: string;
  host: string;
  port: number;
  dataDir: string;
  keysDir: string;
  jobsDir: string;
  logsDir: string;
  token: string;
  allowReal: boolean;
  allowedAppids: string[];
  maxPackageBytes: number;
  maxUncompressedBytes: number;
  maxFiles: number;
  maxFileBytes: number;
  taskTimeoutMs: number;
  concurrency: number;
  rateLimitPerMinute: number;
  taskRateLimitPerMinute: number;
  minFreeDiskBytes: number;
  historyLimit: number;
  taskPollIntervalMs: number;
}

function numberEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} 必须是 ${min} 到 ${max} 之间的数字，当前：${raw}`);
  }
  return Math.floor(value);
}

export function readVersion(): string {
  try {
    const file = path.join(__dirname, '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: string };
    return pkg.version || '0.1.0';
  } catch {
    return '0.1.0';
  }
}

/**
 * 执行器配置。默认拒绝真实上传（CI_ALLOW_REAL=0），部署时由管理员显式开启。
 * token 必须由环境提供，不写进镜像、Git 或任何日志。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): CiRunnerConfig {
  const token = String(env.CI_RUNNER_TOKEN || '').trim();
  if (!token) throw new Error('缺少 CI_RUNNER_TOKEN；请由管理员在 /opt/wechat-ci-runner/.env 中配置');
  if (token.length < 16) throw new Error('CI_RUNNER_TOKEN 太短，至少 16 个字符');

  const allowed = String(env.CI_ALLOWED_APPIDS || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
  for (const appid of allowed) {
    if (!isValidAppId(appid)) throw new Error(`CI_ALLOWED_APPIDS 里有不合法的 AppID：${appid}`);
  }

  const dataDir = path.resolve(env.CI_DATA_DIR || './.ci-runner/data');
  const keysDir = path.resolve(env.CI_KEYS_DIR || './.ci-runner/keys');
  const jobsDir = path.resolve(env.CI_JOBS_DIR || './.ci-runner/jobs');
  const logsDir = path.resolve(env.CI_LOGS_DIR || './.ci-runner/logs');
  const maxPackageBytes = numberEnv(env, 'CI_MAX_PACKAGE_BYTES', 64 * 1024 * 1024, 1024, 500 * 1024 * 1024);
  const maxUncompressedBytes = numberEnv(env, 'CI_MAX_UNCOMPRESSED_BYTES', 256 * 1024 * 1024, maxPackageBytes, 1024 * 1024 * 1024);

  return {
    service: CI_SERVICE_NAME,
    version: readVersion(),
    host: env.CI_HOST || '0.0.0.0',
    port: numberEnv(env, 'CI_PORT', CI_DEFAULT_PORT, 1, 65535),
    dataDir,
    keysDir,
    jobsDir,
    logsDir,
    token,
    allowReal: env.CI_ALLOW_REAL === '1',
    allowedAppids: allowed,
    maxPackageBytes,
    maxUncompressedBytes,
    maxFiles: numberEnv(env, 'CI_MAX_FILES', 20_000, 1, 200_000),
    maxFileBytes: numberEnv(env, 'CI_MAX_FILE_BYTES', 32 * 1024 * 1024, 1024, 200 * 1024 * 1024),
    taskTimeoutMs: numberEnv(env, 'CI_TASK_TIMEOUT_MS', 10 * 60_000, 10_000, 60 * 60_000),
    concurrency: numberEnv(env, 'CI_CONCURRENCY', 1, 1, 4),
    rateLimitPerMinute: numberEnv(env, 'CI_RATE_LIMIT_PER_MINUTE', 60, 0, 10_000),
    taskRateLimitPerMinute: numberEnv(env, 'CI_TASK_RATE_LIMIT_PER_MINUTE', 10, 0, 1_000),
    minFreeDiskBytes: numberEnv(env, 'CI_MIN_FREE_DISK_BYTES', 1024 * 1024 * 1024, 0, 64 * 1024 * 1024 * 1024),
    historyLimit: numberEnv(env, 'CI_HISTORY_LIMIT', 200, 1, 10_000),
    taskPollIntervalMs: numberEnv(env, 'CI_POLL_INTERVAL_MS', 1000, 100, 60_000)
  };
}

export function ensureDirectories(config: CiRunnerConfig): void {
  for (const dir of [config.dataDir, config.keysDir, config.jobsDir, config.logsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
