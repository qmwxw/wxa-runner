import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { KEY_MAX_BYTES, privateKeyValidationError } from '@open-wxa/wxa-ci-runner';

export interface ProjectKeyInfo {
  detected: boolean;
  /** 项目内的相对路径，如 .key/private.wx....key；不返回服务器绝对路径 */
  relativePath: string | null;
  sha256: string | null;
  short: string | null;
  error: string | null;
}

export interface ProjectKeyContent extends ProjectKeyInfo {
  content: Buffer;
}

/**
 * 只接受项目根目录 .key 下的普通文件：
 * .key/private.<appid>.key 或 .key/<appid>.key；拒绝符号链接、目录和超大文件。
 * 调用方只在管理员确认同步时使用 content；状态展示只使用哈希。
 */
export function inspectProjectKey(projectRoot: string, appid: string, options: { content?: boolean } = {}): ProjectKeyInfo | ProjectKeyContent {
  const empty: ProjectKeyInfo = { detected: false, relativePath: null, sha256: null, short: null, error: null };
  const dir = path.join(projectRoot, '.key');
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(dir);
  } catch {
    return { ...empty, error: `没有找到 .key 目录；应为 .key/private.${appid}.key` };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { ...empty, error: '.key 必须是项目根目录下的普通目录，不能是符号链接' };
  }
  const candidates = [
    path.join(dir, `private.${appid}.key`),
    path.join(dir, `${appid}.key`)
  ];
  for (const file of candidates) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch {
      continue;
    }
    const relativePath = `.key/${path.basename(file)}`;
    if (stat.isSymbolicLink()) return { ...empty, relativePath, error: `私钥不能是符号链接：${relativePath}` };
    if (!stat.isFile()) continue;
    if (stat.size > KEY_MAX_BYTES) return { ...empty, relativePath, error: `私钥超过 ${KEY_MAX_BYTES} 字节` };
    const content = fs.readFileSync(file);
    const invalid = privateKeyValidationError(content);
    if (invalid) return { ...empty, relativePath, error: `${relativePath} 不可用：${invalid}` };
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    const info: ProjectKeyInfo = {
      detected: true,
      relativePath,
      sha256,
      short: sha256.slice(0, 12),
      error: null
    };
    return options.content ? { ...info, content } : info;
  }
  return { ...empty, error: `没有找到项目私钥：.key/private.${appid}.key 或 .key/${appid}.key` };
}

export function sha256Buffer(content: Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}
