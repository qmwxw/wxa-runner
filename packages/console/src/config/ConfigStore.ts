import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { ProjectRecord } from '../shared/types';
import { now } from '../shared/types';

interface StoreFile {
  version: 1;
  projects: ProjectRecord[];
}

export class ConfigStore {
  private readonly file: string;
  private records: ProjectRecord[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(private readonly dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'projects.json');
    this.load();
  }

  list(): ProjectRecord[] {
    return this.records.map(record => ({ ...record, env: { ...record.env } }));
  }

  get(id: string): ProjectRecord | undefined {
    const record = this.records.find(item => item.id === id);
    return record ? { ...record, env: { ...record.env } } : undefined;
  }

  findByPath(projectPath: string): ProjectRecord | undefined {
    return this.records.find(item => item.path === projectPath);
  }

  add(record: ProjectRecord): ProjectRecord {
    if (this.records.some(item => item.id === record.id)) throw new Error(`项目 ID 已存在：${record.id}`);
    if (this.records.some(item => item.path === record.path)) throw new Error(`项目已经添加：${record.path}`);
    this.records.push({ ...record, env: { ...record.env } });
    this.persist();
    return this.get(record.id)!;
  }

  update(id: string, patch: Partial<Omit<ProjectRecord, 'id' | 'createdAt'>>): ProjectRecord {
    const index = this.records.findIndex(item => item.id === id);
    if (index < 0) throw new Error(`项目不存在：${id}`);
    const current = this.records[index];
    const next: ProjectRecord = {
      ...current,
      ...patch,
      id: current.id,
      path: patch.path ?? current.path,
      env: patch.env ? { ...patch.env } : { ...current.env },
      createdAt: current.createdAt,
      updatedAt: now()
    };
    this.records[index] = next;
    this.persist();
    return { ...next, env: { ...next.env } };
  }

  remove(id: string): boolean {
    const next = this.records.filter(item => item.id !== id);
    if (next.length === this.records.length) return false;
    this.records = next;
    this.persist();
    return true;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  static idFor(projectPath: string): string {
    return crypto.createHash('sha1').update(projectPath).digest('hex').slice(0, 12);
  }

  private load(): void {
    if (!fs.existsSync(this.file)) {
      this.records = [];
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as StoreFile;
      if (parsed.version !== 1 || !Array.isArray(parsed.projects)) throw new Error('格式不正确');
      this.records = parsed.projects.filter(isProjectRecord).map(record => ({ ...record, env: { ...record.env } }));
    } catch (error) {
      // 配置损坏时保留现场，避免后台因为一个坏文件起不来
      const backup = `${this.file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.file, backup);
      } catch {
        // ignore
      }
      console.warn(`[wxa-console] 项目配置读取失败，已备份到 ${backup}：${(error as Error).message}`);
      this.records = [];
    }
  }

  private persist(): void {
    const data: StoreFile = { version: 1, projects: this.records };
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.listeners.forEach(listener => listener());
  }
}

function isProjectRecord(value: unknown): value is ProjectRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<ProjectRecord>;
  return (
    typeof record.id === 'string' &&
    typeof record.path === 'string' &&
    typeof record.projectPath === 'string' &&
    typeof record.name === 'string' &&
    typeof record.createdAt === 'string' &&
    typeof record.updatedAt === 'string' &&
    !!record.env &&
    typeof record.env === 'object'
  );
}