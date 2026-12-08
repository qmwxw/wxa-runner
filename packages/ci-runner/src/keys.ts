import fs from 'fs';
import path from 'path';
import { CiError } from './errors';
import type { Logger } from './logger';
import { isValidAppId, shortFingerprint } from './security';
import type { CiKeyStatus } from './protocol';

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

function looksLikePrivateKey(content: Buffer): boolean {
  if (content.length < 64 || content.length > 64 * 1024) return false;
  const text = content.toString('utf8');
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) && /-----END [A-Z ]*PRIVATE KEY-----/.test(text);
}
