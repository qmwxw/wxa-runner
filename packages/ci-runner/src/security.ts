import crypto from 'crypto';

export const APPID_PATTERN = /^wx[0-9a-f]{16}$/i;

export function isValidAppId(appid: string): boolean {
  return typeof appid === 'string' && APPID_PATTERN.test(appid);
}

/** 固定时间比较；先做 SHA-256，避免输入长度影响时序。 */
export function secureEquals(expected: string, supplied: string): boolean {
  if (typeof expected !== 'string' || typeof supplied !== 'string') return false;
  const left = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const right = crypto.createHash('sha256').update(supplied, 'utf8').digest();
  return crypto.timingSafeEqual(left, right);
}

export function sha256Text(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function shortFingerprint(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/** 版本号只允许可打印字符，不允许换行/控制字符；微信侧长度有限，这里保守限制 64。 */
export function sanitizeVersion(input: unknown): string {
  const value = typeof input === 'string' ? input.trim() : '';
  if (!value) throw new Error('需要 version');
  if (value.length > 64) throw new Error('version 过长（最多 64 个字符）');
  // oxlint-disable-next-line no-control-regex -- 主动拒绝控制字符
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error('version 含有非法控制字符');
  return value;
}

export function sanitizeDesc(input: unknown): string {
  const value = typeof input === 'string' ? input.trim() : '';
  if (!value) throw new Error('需要 desc');
  if (value.length > 500) throw new Error('desc 过长（最多 500 个字符）');
  // oxlint-disable-next-line no-control-regex -- 允许换行/制表符，拒绝其余控制字符
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new Error('desc 含有非法控制字符');
  return value;
}

/** 审计里的操作者标识：只保留可打印字符，长度有限。 */
export function sanitizeActor(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const value = input.replace(/[^\w.@:/ -]/g, '').trim().slice(0, 120);
  return value || null;
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<private-key>'],
  [/(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/gi, '$1<redacted>'],
  [/(\bbearer\s+)[^\s,;]+/gi, '$1<redacted>'],
  [/((?:token|secret|password|private[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, '$1<redacted>'],
  [/(wx[0-9a-f]{16}[^\s]*\.key)/gi, '<wechat-key-file>']
];

/**
 * 日志/错误/任务记录统一脱敏。除了固定模式，调用方再传入运行期密钥
 * （CI_RUNNER_TOKEN、一次性授权）和私钥目录，避免任何形式的泄露。
 */
export function redactText(input: unknown, secrets: Array<string | undefined | null> = [], keyDirs: string[] = []): string {
  let text = typeof input === 'string' ? input : String(input);
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      text = text.split(secret).join('<redacted>');
    }
  }
  for (const dir of keyDirs) {
    if (dir) text = text.split(dir).join('<keys-dir>');
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

export class RateLimiter {
  private readonly buckets = new Map<string, { windowStart: number; count: number }>();
  private lastSweep = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000
  ) {}

  /** 返回是否放行；拒绝时给出需要等待的秒数。 */
  check(key: string): { allowed: boolean; retryAfterSeconds: number } {
    if (this.limit <= 0) return { allowed: true, retryAfterSeconds: 0 };
    const now = Date.now();
    this.sweep(now);
    const bucket = this.buckets.get(key);
    if (!bucket || now - bucket.windowStart >= this.windowMs) {
      this.buckets.set(key, { windowStart: now, count: 1 });
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (bucket.count >= this.limit) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((bucket.windowStart + this.windowMs - now) / 1000)) };
    }
    bucket.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < this.windowMs) return;
    this.lastSweep = now;
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.windowStart >= this.windowMs) this.buckets.delete(key);
    }
  }
}
