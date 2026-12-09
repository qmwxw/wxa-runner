import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { CiError } from './errors';
import type { Logger } from './logger';
import { isValidAppId, shortFingerprint } from './security';
import type { CiKeyStatus } from './protocol';

export const KEY_MAX_BYTES = 16 * 1024;

export interface KeyInfo {
  path: string;
  fingerprint: string;
}

/**
 * 上传私钥只从 CI_KEYS_DIR/<appid>.key 读取：
 * - 不跟随符号链接，避免密钥目录被绕过；
 * - 只返回 SHA-256 指纹，绝不返回私钥内容；
 * - 未在 CI_ALLOWED_APPIDS 白名单里的 AppID 直接拒绝。
 */
export class KeyStore {
  constructor(
    private readonly dir: string,
    private readonly allowedAppids: string[],
    private readonly logger?: Logger
  ) {}

  /**
   * 管理员同步私钥时使用：只接受白名单 AppID 和合法 RSA PEM，
   * 原子写入 keys/<appid>.key，权限固定 0600，返回状态只含指纹。
   */
  install(appid: string, content: Buffer): CiKeyStatus {
    if (!isValidAppId(appid)) throw new CiError('E_APPID_INVALID', `AppID 不合法：${appid || '空'}`, 400);
    if (!this.allowedAppids.length) {
      throw new CiError('E_APPID_ALLOWLIST', '未配置 CI_ALLOWED_APPIDS，拒绝安装私钥', 403);
    }
    if (!this.allowedAppids.includes(appid)) {
      throw new CiError('E_APPID_FORBIDDEN', `AppID 不在 CI_ALLOWED_APPIDS 白名单：${appid}`, 403);
    }
    const invalid = privateKeyValidationError(content);
    if (invalid) throw new CiError('E_KEY_INVALID', invalid, 400);

    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = this.keyFile(appid);
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new CiError('E_KEY_INVALID', `${appid} 的私钥目标不能是符号链接或目录`, 409);
      }
    } catch (error) {
      if (error instanceof CiError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new CiError('E_KEY_WRITE', `无法检查 ${appid} 的私钥目标`, 500);
      }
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
    this.logger?.info('私钥已安装', { appid, keyFingerprint: shortFingerprint(content) });
    return this.status(appid);
  }

  status(appid: string): CiKeyStatus {
    if (!isValidAppId(appid)) {
      return { appid, keyConfigured: false, keyFingerprint: null, allowed: false, keyError: 'AppID 不合法' };
    }
    const allowed = this.allowedAppids.length ? this.allowedAppids.includes(appid) : true;
    const file = this.keyFile(appid);
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) {
        return { appid, keyConfigured: false, keyFingerprint: null, allowed, keyError: '私钥文件不能是符号链接' };
      }
      if (!stat.isFile()) {
        return { appid, keyConfigured: false, keyFingerprint: null, allowed, keyError: '私钥路径不是普通文件' };
      }
      const content = fs.readFileSync(file);
      if (!looksLikePrivateKey(content)) {
        return { appid, keyConfigured: false, keyFingerprint: null, allowed, keyError: '私钥文件格式不正确' };
      }
      return { appid, keyConfigured: true, keyFingerprint: shortFingerprint(content), allowed };
    } catch {
      return { appid, keyConfigured: false, keyFingerprint: null, allowed, keyError: '没有配置上传私钥' };
    }
  }

  require(appid: string): KeyInfo {
    if (!isValidAppId(appid)) throw new CiError('E_APPID_INVALID', `AppID 不合法：${appid || '空'}`, 400);
    if (this.allowedAppids.length && !this.allowedAppids.includes(appid)) {
      throw new CiError('E_APPID_FORBIDDEN', `AppID 不在 CI_ALLOWED_APPIDS 白名单：${appid}`, 403);
    }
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
    return { path: file, fingerprint: shortFingerprint(content) };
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

function looksLikePrivateKey(content: Buffer): boolean {
  if (content.length < 64 || content.length > 64 * 1024) return false;
  const text = content.toString('utf8');
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) && /-----END [A-Z ]*PRIVATE KEY-----/.test(text);
}
