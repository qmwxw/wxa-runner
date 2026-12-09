import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { AllowlistStore } from './allowlist';
import { CiError } from './errors';
import type { Logger } from './logger';
import { isValidAppId, shortFingerprint } from './security';
import type { CiKeyStatus } from './protocol';

export const KEY_MAX_BYTES = 16 * 1024;

export interface KeyInfo {
  path: string;
  fingerprint: string;
  sha256: string;
}

export interface KeyInstallOptions {
  /** 显式允许替换不同内容的现有私钥；必须由管理员确认同步后传入 */
  replaceExisting?: boolean;
}

type AllowlistSource = AllowlistStore | string[];

/**
 * 上传私钥只从 keys/<appid>.key 读取：
 * - 不跟随符号链接，避免密钥目录被绕过；
 * - 只返回 SHA-256/指纹，绝不返回私钥内容；
 * - 动态白名单由 AllowlistStore 提供，增删立即生效。
 */
export class KeyStore {
  constructor(
    private readonly dir: string,
    private readonly allowlist: AllowlistSource,
    private readonly logger?: Logger
  ) {}

  /**
   * 管理员同步私钥时使用：只接受白名单 AppID 和合法 RSA PEM，
   * 原子写入 keys/<appid>.key，权限固定 0600，返回状态只含哈希。
   */
  install(appid: string, content: Buffer, options: KeyInstallOptions = {}): CiKeyStatus {
    if (!isValidAppId(appid)) throw new CiError('E_APPID_INVALID', `AppID 不合法：${appid || '空'}`, 400);
    this.assertAllowed(appid, '安装私钥');
    const invalid = privateKeyValidationError(content);
    if (invalid) throw new CiError('E_KEY_INVALID', invalid, 400);

    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = this.keyFile(appid);
    let existing: Buffer | null = null;
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new CiError('E_KEY_INVALID', `${appid} 的私钥目标不能是符号链接或目录`, 409);
      }
      existing = fs.readFileSync(file);
    } catch (error) {
      if (error instanceof CiError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new CiError('E_KEY_WRITE', `无法检查 ${appid} 的私钥目标`, 500);
      }
    }

    if (existing && existing.equals(content)) {
      return this.status(appid);
    }
    if (existing && !options.replaceExisting) {
      throw new CiError(
        'E_KEY_EXISTS',
        `${appid} 已存在不同的私钥；变更私钥需要管理员重新确认并显式允许替换`,
        409
      );
    }

    const temporary = path.join(this.dir, `.${appid}-${crypto.randomBytes(8).toString('hex')}.tmp`);
    let fd: number | null = null;
    try {
      fd = fs.openSync(temporary, 'wx', 0o600);
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, file);
      fs.chmodSync(file, 0o600);
    } catch (error) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      fs.rmSync(temporary, { force: true });
      this.logger?.warn('私钥写入失败', { appid, error: (error as Error).message });
      throw new CiError('E_KEY_WRITE', `写入 ${appid} 的私钥失败`, 500);
    }
    this.logger?.info('私钥已安装', { appid, keySha256: sha256(content), keyFingerprint: shortFingerprint(content) });
    return this.status(appid);
  }

  remove(appid: string): { removed: boolean; sha256: string | null } {
    if (!isValidAppId(appid)) throw new CiError('E_APPID_INVALID', `AppID 不合法：${appid || '空'}`, 400);
    const file = this.keyFile(appid);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch {
      return { removed: false, sha256: null };
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new CiError('E_KEY_INVALID', `${appid} 的私钥不是 keys 目录下的普通文件`, 409);
    }
    const content = fs.readFileSync(file);
    const fingerprint = sha256(content);
    fs.rmSync(file);
    this.logger?.info('私钥已删除', { appid, keySha256: fingerprint });
    return { removed: true, sha256: fingerprint };
  }

  status(appid: string): CiKeyStatus {
    if (!isValidAppId(appid)) {
      return { appid, keyConfigured: false, keyFingerprint: null, keySha256: null, allowed: false, keyError: 'AppID 不合法' };
    }
    const allowed = this.isAllowed(appid);
    const file = this.keyFile(appid);
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) {
        return { appid, keyConfigured: false, keyFingerprint: null, keySha256: null, allowed, keyError: '私钥文件不能是符号链接' };
      }
      if (!stat.isFile()) {
        return { appid, keyConfigured: false, keyFingerprint: null, keySha256: null, allowed, keyError: '私钥路径不是普通文件' };
      }
      const content = fs.readFileSync(file);
      if (!looksLikePrivateKey(content)) {
        return { appid, keyConfigured: false, keyFingerprint: null, keySha256: null, allowed, keyError: '私钥文件格式不正确' };
      }
      return {
        appid,
        keyConfigured: true,
        keyFingerprint: shortFingerprint(content),
        keySha256: sha256(content),
        allowed
      };
    } catch {
      return { appid, keyConfigured: false, keyFingerprint: null, keySha256: null, allowed, keyError: '没有配置上传私钥' };
    }
  }

  require(appid: string): KeyInfo {
    if (!isValidAppId(appid)) throw new CiError('E_APPID_INVALID', `AppID 不合法：${appid || '空'}`, 400);
    this.assertAllowed(appid, '执行真实任务');
    const file = this.keyFile(appid);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch {
      throw new CiError('E_KEY_MISSING', `没有找到 ${appid} 的上传私钥；请由管理员放到 keys/${appid}.key`, 409);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new CiError('E_KEY_INVALID', `${appid} 的私钥必须是 keys 目录下的普通文件，不能是符号链接`, 409);
    }
    const content = fs.readFileSync(file);
    if (!looksLikePrivateKey(content)) {
      throw new CiError('E_KEY_INVALID', `${appid} 的私钥格式不正确`, 409);
    }
    return { path: file, fingerprint: shortFingerprint(content), sha256: sha256(content) };
  }

  private isAllowed(appid: string): boolean {
    if (Array.isArray(this.allowlist)) {
      return this.allowlist.length ? this.allowlist.includes(appid) : true;
    }
    return this.allowlist.has(appid);
  }

  private assertAllowed(appid: string, action: string): void {
    if (Array.isArray(this.allowlist)) {
      if (!this.allowlist.length) {
        throw new CiError('E_APPID_ALLOWLIST', '未配置 CI_ALLOWED_APPIDS，拒绝安装私钥', 403);
      }
      if (!this.allowlist.includes(appid)) {
        throw new CiError('E_APPID_FORBIDDEN', `AppID 不在 CI_ALLOWED_APPIDS 白名单：${appid}`, 403);
      }
      return;
    }
    if (!this.allowlist.has(appid)) {
      throw new CiError('E_APPID_FORBIDDEN', `AppID 不在执行器白名单：${appid}，${action}被拒绝`, 403);
    }
  }

  private keyFile(appid: string): string {
    return path.join(this.dir, `${appid}.key`);
  }
}

/** 返回 null 表示是可用的 RSA 私钥；错误信息不包含密钥内容。 */
export function privateKeyValidationError(content: Buffer): string | null {
  if (content.length < 512 || content.length > KEY_MAX_BYTES) {
    return `私钥大小必须在 512 到 ${KEY_MAX_BYTES} 字节之间`;
  }
  if (!looksLikePrivateKey(content)) return '私钥不是合法的 PEM 格式';
  try {
    const key = crypto.createPrivateKey(content);
    if (key.asymmetricKeyType !== 'rsa') return '私钥必须是 RSA 密钥';
    const modulusLength = key.asymmetricKeyDetails?.modulusLength || 0;
    if (modulusLength < 2048) return 'RSA 私钥至少需要 2048 位';
    return null;
  } catch {
    return '私钥不是合法的 RSA PEM 私钥';
  }
}

export function keySha256(content: Buffer): string {
  return sha256(content);
}

function sha256(content: Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function looksLikePrivateKey(content: Buffer): boolean {
  if (content.length < 64 || content.length > 64 * 1024) return false;
  const text = content.toString('utf8');
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) && /-----END [A-Z ]*PRIVATE KEY-----/.test(text);
}
