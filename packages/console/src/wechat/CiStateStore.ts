import fs from 'fs';
import path from 'path';
import type { CiApproval, CiKeyState } from '../shared/types';

export interface CiProjectSyncRecord {
  projectId: string;
  appid: string;
  approval: CiApproval;
  approvedAt: string | null;
  approvedBy: string | null;
  revokedAt: string | null;
  localKeyPath: string | null;
  localKeySha256: string | null;
  remoteKeySha256: string | null;
  remoteKeyFingerprint: string | null;
  remoteAllowed: boolean | null;
  allowlistRevision: number | null;
  keyState: CiKeyState;
  lastSyncAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface CiTombstone {
  appid: string;
  projectId: string;
  revokedAt: string;
  revokedBy: string | null;
  allowlistRemoved: boolean;
  keyRemoved: boolean;
  lastError: string | null;
  attempts: number;
  nextRetryAt: string | null;
}

export interface CiRemoteSyncState {
  url: string | null;
  reachable: boolean | null;
  allowlistRevision: number | null;
  allowlistCount: number | null;
  lastSyncAt: string | null;
  lastError: string | null;
  nextRetryAt: string | null;
  attempts: number;
}

export interface CiStateFile {
  version: 1;
  projects: CiProjectSyncRecord[];
  tombstones: CiTombstone[];
  remote: CiRemoteSyncState;
  updatedAt: string;
}

export class CiStateStore {
  private readonly file: string;
  private state: CiStateFile;
  readonly fresh: boolean;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'ci-sync.json');
    this.fresh = !fs.existsSync(this.file);
    this.state = this.load();
  }

  snapshot(): CiStateFile {
    return JSON.parse(JSON.stringify(this.state)) as CiStateFile;
  }

  projects(): CiProjectSyncRecord[] {
    return this.state.projects.map(record => ({ ...record }));
  }

  get(projectId: string): CiProjectSyncRecord | undefined {
    const record = this.state.projects.find(item => item.projectId === projectId);
    return record ? { ...record } : undefined;
  }

  upsert(record: CiProjectSyncRecord): CiProjectSyncRecord {
    const index = this.state.projects.findIndex(item => item.projectId === record.projectId);
    if (index >= 0) this.state.projects[index] = record;
    else this.state.projects.push(record);
    this.persist();
    return { ...record };
  }

  patch(projectId: string, patch: Partial<CiProjectSyncRecord>): CiProjectSyncRecord | undefined {
    const index = this.state.projects.findIndex(item => item.projectId === projectId);
    if (index < 0) return undefined;
    const next = { ...this.state.projects[index], ...patch, projectId, updatedAt: patch.updatedAt || new Date().toISOString() };
    this.state.projects[index] = next;
    this.persist();
    return { ...next };
  }

  removeProject(projectId: string): void {
    const next = this.state.projects.filter(item => item.projectId !== projectId);
    if (next.length === this.state.projects.length) return;
    this.state.projects = next;
    this.persist();
  }

  tombstones(): CiTombstone[] {
    return this.state.tombstones.map(item => ({ ...item }));
  }

  setTombstone(tombstone: CiTombstone): void {
    const index = this.state.tombstones.findIndex(item => item.appid === tombstone.appid);
    if (index >= 0) this.state.tombstones[index] = tombstone;
    else this.state.tombstones.push(tombstone);
    this.persist();
  }

  clearTombstone(appid: string): void {
    const next = this.state.tombstones.filter(item => item.appid !== appid);
    if (next.length === this.state.tombstones.length) return;
    this.state.tombstones = next;
    this.persist();
  }

  remote(): CiRemoteSyncState {
    return { ...this.state.remote };
  }

  setRemote(patch: Partial<CiRemoteSyncState>): CiRemoteSyncState {
    this.state.remote = { ...this.state.remote, ...patch, url: patch.url !== undefined ? patch.url : this.state.remote.url };
    this.persist();
    return { ...this.state.remote };
  }

  private load(): CiStateFile {
    if (!fs.existsSync(this.file)) return emptyState();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as CiStateFile;
      if (parsed.version !== 1 || !Array.isArray(parsed.projects) || !Array.isArray(parsed.tombstones) || !parsed.remote) {
        throw new Error('格式不正确');
      }
      return parsed;
    } catch (error) {
      const backup = `${this.file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.file, backup);
      } catch {
        // ignore
      }
      console.warn(`[wxa-console] CI 同步状态读取失败，已备份到 ${backup}：${(error as Error).message}`);
      return emptyState();
    }
  }

  private persist(): void {
    const next: CiStateFile = { ...this.state, updatedAt: new Date().toISOString() };
    this.state = next;
    const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      // ignore
    }
  }
}

function emptyState(): CiStateFile {
  return {
    version: 1,
    projects: [],
    tombstones: [],
    remote: {
      url: null,
      reachable: null,
      allowlistRevision: null,
      allowlistCount: null,
      lastSyncAt: null,
      lastError: null,
      nextRetryAt: null,
      attempts: 0
    },
    updatedAt: new Date().toISOString()
  };
}
