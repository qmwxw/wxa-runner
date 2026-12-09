import fs from 'fs';
import path from 'path';
import { CiError } from './errors';
import type { Logger } from './logger';
import type { CiAllowlistSnapshot } from './protocol';
import { isValidAppId } from './security';
import { nowIso } from './time';

interface AllowlistFile {
  version: 1;
  appids: string[];
  revision: number;
  updatedAt: string;
  updatedBy: string | null;
  source: 'file';
}

export type AllowlistMode = 'file' | 'env';

export interface AllowlistStoreOptions {
  file: string;
  seed: string[];
  mode: AllowlistMode;
  allowReal: boolean;
  logger?: Logger;
}

/**
 * 执行器白名单。file 模式以挂载的 allowlist.json 为准，运行时增删立即生效并原子落盘；
 * env 模式只读 CI_ALLOWED_APPIDS，作为应急回滚。白名单操作永远不会读写私钥。
 */
export class AllowlistStore {
  private appids: string[] = [];
  private revision = 0;
  private updatedAt = nowIso();
  private updatedBy: string | null = null;
  private readonly source: 'file' | 'env';

  constructor(private readonly options: AllowlistStoreOptions) {
    this.source = options.mode;
    if (options.mode === 'env') {
      this.appids = normalize(options.seed);
      this.updatedAt = nowIso();
      return;
    }
    this.loadOrSeed();
  }

  has(appid: string): boolean {
    return this.appids.includes(appid.toLowerCase());
  }

  list(): string[] {
    return [...this.appids];
  }

  snapshot(): CiAllowlistSnapshot {
    return {
      appids: [...this.appids],
      revision: this.revision,
      updatedAt: this.updatedAt,
      updatedBy: this.updatedBy,
      source: this.source
    };
  }

  add(appid: string, actor?: string | null): { changed: boolean; allowlist: CiAllowlistSnapshot } {
    this.assertWritable();
    const value = normalizeAppid(appid);
    if (this.appids.includes(value)) return { changed: false, allowlist: this.snapshot() };
    this.appids = normalize([...this.appids, value]);
    this.revision += 1;
    this.updatedAt = nowIso();
    this.updatedBy = actor || null;
    this.persist();
    this.options.logger?.info('远程白名单新增 AppID', { appid: value, revision: this.revision, actor: this.updatedBy });
    return { changed: true, allowlist: this.snapshot() };
  }

  remove(appid: string, actor?: string | null): { changed: boolean; allowlist: CiAllowlistSnapshot } {
    this.assertWritable();
    const value = normalizeAppid(appid);
    if (!this.appids.includes(value)) return { changed: false, allowlist: this.snapshot() };
    const next = this.appids.filter(item => item !== value);
    if (this.options.allowReal && next.length === 0) {
      throw new CiError('E_ALLOWLIST_EMPTY', 'CI_ALLOW_REAL=1 时不能删除最后一个白名单 AppID', 409);
    }
    this.appids = next;
    this.revision += 1;
    this.updatedAt = nowIso();
    this.updatedBy = actor || null;
    this.persist();
    this.options.logger?.info('远程白名单移除 AppID', { appid: value, revision: this.revision, actor: this.updatedBy });
    return { changed: true, allowlist: this.snapshot() };
  }

  private assertWritable(): void {
    if (this.source !== 'file') {
      throw new CiError('E_ALLOWLIST_READONLY', 'CI_ALLOWLIST_MODE=env 时白名单只读', 409);
    }
  }

  private loadOrSeed(): void {
    const file = this.options.file;
    if (fs.existsSync(file)) {
      let parsed: Partial<AllowlistFile>;
      try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<AllowlistFile>;
      } catch (error) {
        throw new CiError(
          'E_ALLOWLIST_CORRUPT',
          `白名单文件损坏：${file}；请修复或从 ${file}.bak 恢复（${(error as Error).message}）`,
          500
        );
      }
      if (parsed.version !== 1 || !Array.isArray(parsed.appids)) {
        throw new CiError('E_ALLOWLIST_CORRUPT', `白名单文件格式不正确：${file}`, 500);
      }
      this.appids = normalize(parsed.appids.map(value => normalizeAppid(value)));
      this.revision = Number.isInteger(parsed.revision) ? Number(parsed.revision) : 0;
      this.updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : nowIso();
      this.updatedBy = typeof parsed.updatedBy === 'string' ? parsed.updatedBy : null;
      if (this.options.allowReal && !this.appids.length) {
        throw new CiError('E_ALLOWLIST_EMPTY', 'CI_ALLOW_REAL=1 时白名单不能为空', 500);
      }
      return;
    }
    this.appids = normalize(this.options.seed.map(value => normalizeAppid(value)));
    this.revision = this.appids.length ? 1 : 0;
    this.updatedAt = nowIso();
    this.updatedBy = 'bootstrap';
    if (this.appids.length || !this.options.allowReal) this.persist();
  }

  private persist(): void {
    const file = this.options.file;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const data: AllowlistFile = {
      version: 1,
      appids: [...this.appids],
      revision: this.revision,
      updatedAt: this.updatedAt,
      updatedBy: this.updatedBy,
      source: 'file'
    };
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(tmp, 0o600);
    if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  }
}

function normalizeAppid(appid: string): string {
  const value = String(appid || '').trim().toLowerCase();
  if (!isValidAppId(value)) throw new CiError('E_APPID_INVALID', `AppID 不合法：${appid || '空'}`, 400);
  return value;
}

function normalize(values: string[]): string[] {
  return [...new Set(values)].sort();
}
