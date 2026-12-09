import fs from 'fs';
import path from 'path';
import { CI_DEFAULT_PORT, CI_SERVICE_NAME } from './protocol';
import { isValidAppId } from './security';

export interface CiRunnerConfig {
  service: typeof CI_SERVICE_NAME;
  version: string;
  host: string;
  port: number;
  tmpDir: string;
  keysDir: string;
  allowlistFile: string;
  allowlistMode: 'file' | 'env';
  token: string;
  allowReal: boolean;
  allowedAppids: string[];
  maxPackageBytes: number;
  maxUncompressedBytes: number;
  maxFiles: number;
  maxFileBytes: number;
  taskTimeoutMs: number;
  resultTtlMs: number;
  rateLimitPerMinute: number;
  taskRateLimitPerMinute: number;
  minFreeDiskBytes: number;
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
 * token 只放在腾讯云 .env，不写进镜像、Git 或日志。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): CiRunnerConfig {
  const token = String(env.CI_RUNNER_TOKEN || '').trim();
  if (!token) throw new Error('缺少 CI_RUNNER_TOKEN；请由管理员在 /data/wechat-ci-runner/.env 中配置');
  if (token.length < 16) throw new Error('CI_RUNNER_TOKEN 太短，至少 16 个字符');

  const allowed = String(env.CI_ALLOWED_APPIDS || '')
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
  for (const appid of allowed) {
    if (!isValidAppId(appid)) throw new Error(`CI_ALLOWED_APPIDS 里有不合法的 AppID：${appid}`);
  }
  const allowlistMode = String(env.CI_ALLOWLIST_MODE || 'file').toLowerCase();
  if (allowlistMode !== 'file' && allowlistMode !== 'env') {
    throw new Error('CI_ALLOWLIST_MODE 只能是 file 或 env');
  }
  const keysDir = path.resolve(env.CI_KEYS_DIR || './.ci-runner/keys');
  const allowlistFile = path.resolve(
    env.CI_ALLOWLIST_FILE || path.join(path.dirname(keysDir), 'config', 'allowlist.json')
  );
  const allowReal = env.CI_ALLOW_REAL === '1';
  const hasAllowlistFile = allowlistMode === 'file' && fs.existsSync(allowlistFile);
  if (allowReal && !hasAllowlistFile && !allowed.length) {
    throw new Error('CI_ALLOW_REAL=1 时必须配置 CI_ALLOWED_APPIDS 或已存在 allowlist.json');
  }

  const maxPackageBytes = numberEnv(env, 'CI_MAX_PACKAGE_BYTES', 64 * 1024 * 1024, 1024, 500 * 1024 * 1024);
  return {
    service: CI_SERVICE_NAME,
    version: readVersion(),
    host: env.CI_HOST || '0.0.0.0',
    port: numberEnv(env, 'CI_PORT', CI_DEFAULT_PORT, 1, 65535),
    tmpDir: path.resolve(env.CI_TMP_DIR || './.ci-runner/tmp'),
    keysDir,
    allowlistFile,
    allowlistMode,
    token,
    allowReal,
    allowedAppids: allowed,
    maxPackageBytes,
    maxUncompressedBytes: numberEnv(env, 'CI_MAX_UNCOMPRESSED_BYTES', 256 * 1024 * 1024, maxPackageBytes, 1024 * 1024 * 1024),
    maxFiles: numberEnv(env, 'CI_MAX_FILES', 20_000, 1, 200_000),
    maxFileBytes: numberEnv(env, 'CI_MAX_FILE_BYTES', 32 * 1024 * 1024, 1024, 200 * 1024 * 1024),
    taskTimeoutMs: numberEnv(env, 'CI_TASK_TIMEOUT_MS', 10 * 60_000, 10_000, 60 * 60_000),
    resultTtlMs: numberEnv(env, 'CI_RESULT_TTL_MS', 24 * 60 * 60_000, 60_000, 24 * 60 * 60_000),
    rateLimitPerMinute: numberEnv(env, 'CI_RATE_LIMIT_PER_MINUTE', 60, 0, 10_000),
    taskRateLimitPerMinute: numberEnv(env, 'CI_TASK_RATE_LIMIT_PER_MINUTE', 10, 0, 1_000),
    minFreeDiskBytes: numberEnv(env, 'CI_MIN_FREE_DISK_BYTES', 1024 * 1024 * 1024, 0, 64 * 1024 * 1024 * 1024)
  };
}

export function ensureDirectories(config: CiRunnerConfig): void {
  for (const dir of [config.tmpDir, config.keysDir, path.dirname(config.allowlistFile)]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

/**
 * 启动前置检查：持久化目录和白名单必须对实际运行用户可写。
 * 失败时直接给出 uid/gid、路径和修复方式，避免部署时只看到 EACCES 堆栈。
 */
export function assertRuntimeWritable(config: CiRunnerConfig): void {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;
  const identity = `uid=${uid ?? '?'} gid=${gid ?? '?'}`;
  for (const dir of [config.tmpDir, config.keysDir, path.dirname(config.allowlistFile)]) {
    const probe = path.join(dir, `.wxa-write-probe-${process.pid}-${Date.now()}`);
    try {
      const fd = fs.openSync(probe, 'wx', 0o600);
      fs.closeSync(fd);
      fs.rmSync(probe, { force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code || 'UNKNOWN';
      throw new Error(
        `容器运行用户 ${identity} 无法写入 ${dir}（${code}）。` +
        `请把宿主机该目录属主改为 ${uid ?? '?'}:${gid ?? '?'} 并保持 0700；重新运行腾讯云部署脚本会自动校正。` +
        '不要使用 chmod 777 或 root 运行规避。'
      );
    }
  }
  if (fs.existsSync(config.allowlistFile)) {
    try {
      fs.accessSync(config.allowlistFile, fs.constants.R_OK | fs.constants.W_OK);
    } catch {
      throw new Error(
        `容器运行用户 ${identity} 无法读写白名单文件 ${config.allowlistFile}。` +
        '请只修正属主/权限，不要修改文件内容；重新运行部署脚本会自动校正。' +
        '不要使用 chmod 777 或 root 运行规避。'
      );
    }
  }
}
