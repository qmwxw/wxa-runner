import fs from 'fs';
import path from 'path';
import {
  RemoteCiClient,
  RemoteCiError,
  isValidAppId,
  type CiAllowlistSnapshot,
  type CiKeyStatus
} from '@open-wxa/wxa-ci-runner';
import type { ProjectManager } from '../projects/ProjectManager';
import { now } from '../shared/types';
import type {
  CiApproval,
  CiDashboard,
  CiKeyState,
  CiProjectStatus,
  CiRemoteState
} from '../shared/types';
import { CiStateStore, type CiProjectSyncRecord, type CiTombstone } from './CiStateStore';
import { inspectProjectKey, type ProjectKeyContent } from './projectKey';

export interface CiSyncOptions {
  manager: ProjectManager;
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  remoteClient?: RemoteCiClient;
  autoSync?: boolean;
  intervalMs?: number;
}

export interface CiKeySyncOptions {
  actor?: string | null;
  expectedKeySha256?: string;
}

export interface CiKeySyncResult {
  ok: true;
  appid: string;
  skipped: boolean;
  keyFingerprint: string;
  keySha256: string;
  remoteKeySha256: string | null;
  message: string;
}

const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 300_000, 900_000, 3_600_000];

/**
 * NAS 侧 CI 授权同步服务：
 * - 只根据管理员批准的项目增量添加远端白名单，绝不自动清理未知 AppID；
 * - 私钥只在管理员显式确认时读取并发送，状态里只保留 SHA-256；
 * - 远端不可达时记录错误并按退避重试，撤销通过墓碑继续重试。
 */
export class CiSyncService {
  private readonly store: CiStateStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly injectedRemote?: RemoteCiClient;
  private readonly auditDir: string;
  private readonly autoSyncEnabled: boolean;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private syncPromise: Promise<void> | null = null;
  private unsubscribe: (() => void) | null = null;
  private bootstrapped = false;

  constructor(private readonly options: CiSyncOptions) {
    this.env = options.env || process.env;
    this.injectedRemote = options.remoteClient;
    this.autoSyncEnabled = options.autoSync ?? this.env.WXA_CI_AUTO_SYNC === '1';
    const configuredInterval = Number(options.intervalMs || this.env.WXA_CI_SYNC_INTERVAL_MS || 30_000);
    this.intervalMs = Number.isFinite(configuredInterval) ? Math.max(3_000, configuredInterval) : 30_000;
    this.auditDir = path.join(options.dataDir, 'wechat', 'audit');
    fs.mkdirSync(this.auditDir, { recursive: true, mode: 0o700 });
    this.store = new CiStateStore(options.dataDir);
    this.ensureProjects();
    this.store.setRemote({
      url: this.remoteUrl() || null,
      ...(this.store.remote().reachable === null && !this.remoteConfigured() ? { lastError: '远程 CI 未配置' } : {})
    });
    this.unsubscribe = options.manager.store.onChange(() => this.onConfigChange());
  }

  get autoSync(): boolean {
    return this.autoSyncEnabled;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (!this.autoSyncEnabled) return;
      if (this.retryDue()) void this.syncNow('interval').catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref();
    if (this.autoSyncEnabled) void this.syncNow('start').catch(() => undefined);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  isApproved(appid: string): boolean {
    const value = String(appid || '').toLowerCase();
    return this.store.projects().some(record =>
      record.appid === value &&
      record.approval === 'approved' &&
      !this.store.tombstones().some(tombstone => tombstone.appid === value)
    );
  }

  dashboard(includeCandidates = false): CiDashboard {
    this.ensureProjects();
    const records = this.store.projects();
    const projects = records
      .map(record => this.projectStatus(record))
      .sort((a, b) => a.name.localeCompare(b.name));
    const candidates = includeCandidates ? this.candidates() : [];
    return {
      autoSync: this.autoSyncEnabled,
      remote: this.publicRemote(),
      projects,
      candidates,
      updatedAt: now()
    };
  }

  projectStatusByAppid(appid: string): CiProjectStatus | null {
    this.ensureProjects();
    const record = this.store.projects().find(item => item.appid === appid.toLowerCase());
    return record ? this.projectStatus(record) : null;
  }

  async approve(
    projectId: string,
    context: { actor?: string | null } = {},
    options: { syncKey?: boolean } = {}
  ): Promise<{ project: CiProjectStatus; keySync: CiKeySyncResult | null }> {
    this.ensureProjects();
    const record = this.mustRecord(projectId);
    this.store.clearTombstone(record.appid);
    const updated = this.store.patch(projectId, {
      approval: 'approved',
      approvedAt: now(),
      approvedBy: context.actor || null,
      revokedAt: null,
      lastError: null,
      updatedAt: now()
    })!;
    this.audit('ci:approve', updated.appid, projectId, context.actor, true, '管理员批准远程 CI AppID');
    await this.syncNow('approve').catch(() => undefined);
    let keySync: CiKeySyncResult | null = null;
    if (options.syncKey) {
      keySync = await this.syncKey(projectId, { actor: context.actor, expectedKeySha256: updated.localKeySha256 || undefined });
    }
    return {
      project: this.projectStatus(this.store.get(projectId) || updated),
      keySync
    };
  }

  async revoke(
    projectId: string,
    context: { actor?: string | null } = {},
    options: { revokeRemote?: boolean; revokeKey?: boolean } = {}
  ): Promise<CiProjectStatus> {
    this.ensureProjects();
    this.mustRecord(projectId);
    const updated = this.store.patch(projectId, {
      approval: 'revoked',
      revokedAt: now(),
      lastError: null,
      updatedAt: now()
    })!;
    this.audit('ci:revoke', updated.appid, projectId, context.actor, true, '管理员撤销远程 CI 授权');
    if (options.revokeRemote !== false) {
      this.store.setTombstone({
        appid: updated.appid,
        projectId,
        revokedAt: now(),
        revokedBy: context.actor || null,
        allowlistRemoved: false,
        keyRemoved: options.revokeKey !== true,
        lastError: null,
        attempts: 0,
        nextRetryAt: null
      });
      await this.syncNow('revoke').catch(() => undefined);
    }
    return this.projectStatus(this.store.get(projectId) || updated);
  }

  /** 删除项目前调用：默认只删本地状态，不撤销远端；显式 revokeRemote 才创建墓碑。 */
  projectRemoved(projectId: string, context: { actor?: string | null } = {}, options: { revokeRemote?: boolean; revokeKey?: boolean } = {}): void {
    const record = this.store.get(projectId);
    if (!record) return;
    if (options.revokeRemote) {
      const shared = this.store.projects().some(item => item.projectId !== projectId && item.appid === record.appid && item.approval === 'approved');
      if (!shared) {
        this.store.setTombstone({
          appid: record.appid,
          projectId,
          revokedAt: now(),
          revokedBy: context.actor || null,
          allowlistRemoved: false,
          keyRemoved: options.revokeKey !== true,
          lastError: null,
          attempts: 0,
          nextRetryAt: null
        });
        this.audit('ci:revoke', record.appid, projectId, context.actor, true, '删除项目并撤销远端授权');
      }
    }
    this.store.removeProject(projectId);
    if (options.revokeRemote) void this.syncNow('project-removed').catch(() => undefined);
  }

  async syncNow(reason = 'manual'): Promise<void> {
    if (this.syncPromise) return this.syncPromise;
    this.syncPromise = this.runSync(reason).finally(() => {
      this.syncPromise = null;
    });
    return this.syncPromise;
  }

  async check(projectId: string): Promise<CiProjectStatus> {
    this.ensureProjects();
    const record = this.mustRecord(projectId);
    await this.refreshRemoteFor(record);
    return this.projectStatus(this.store.get(projectId) || record);
  }

  async syncKey(projectId: string, options: CiKeySyncOptions = {}): Promise<CiKeySyncResult> {
    this.ensureProjects();
    const record = this.mustRecord(projectId);
    if (record.approval !== 'approved') throw new Error('项目尚未由管理员批准，不能同步私钥');
    const project = this.options.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    const local = inspectProjectKey(project.path, project.appid, { content: true }) as ProjectKeyContent;
    if (!local.detected || !local.content || !local.sha256) {
      throw new Error(local.error || '没有找到可同步的项目私钥');
    }
    if (options.expectedKeySha256 && options.expectedKeySha256 !== local.sha256) {
      throw new Error('项目私钥已变化；请刷新状态并重新确认后再同步');
    }
    const client = this.remote();
    let remoteKey: CiKeyStatus;
    try {
      remoteKey = await client.getKey(project.appid);
    } catch (error) {
      if (error instanceof RemoteCiError && error.status === 404) {
        remoteKey = await client.status(project.appid).then(status => status.key || emptyKey(project.appid));
      } else {
        throw error;
      }
    }
    if (remoteKey.keyConfigured && remoteKey.keySha256 === local.sha256) {
      this.markKeySynced(record, local.sha256, remoteKey.keySha256);
      this.audit('key:sync', project.appid, projectId, options.actor, true, '私钥 SHA-256 一致，跳过发送');
      return {
        ok: true,
        appid: project.appid,
        skipped: true,
        keyFingerprint: local.short || '',
        keySha256: local.sha256,
        remoteKeySha256: remoteKey.keySha256,
        message: 'NAS 与远端私钥 SHA-256 一致，未重复发送'
      };
    }
    if (remoteKey.keyConfigured && !options.expectedKeySha256) {
      throw new Error('远端已有不同的私钥；请刷新状态并确认指纹变化后再同步');
    }
    const installed = await client.installKey(project.appid, local.content, options.actor || undefined, { replaceExisting: true });
    if (!installed.keyConfigured || installed.keySha256 !== local.sha256) {
      this.store.patch(projectId, {
        keyState: 'mismatch',
        remoteKeySha256: installed.keySha256 || null,
        remoteKeyFingerprint: installed.keyFingerprint || null,
        lastError: '远端返回的私钥 SHA-256 与 NAS 不一致',
        updatedAt: now()
      });
      this.audit('key:sync', project.appid, projectId, options.actor, false, '远端返回的私钥 SHA-256 不一致');
      throw new Error('远端返回的私钥 SHA-256 与 NAS 不一致；未标记为同步成功');
    }
    this.markKeySynced(record, local.sha256, installed.keySha256);
    this.audit('key:sync', project.appid, projectId, options.actor, true, `私钥已同步，SHA-256 ${local.sha256.slice(0, 12)}`);
    return {
      ok: true,
      appid: project.appid,
      skipped: false,
      keyFingerprint: installed.keyFingerprint || (local.short || ''),
      keySha256: local.sha256,
      remoteKeySha256: installed.keySha256,
      message: '私钥已同步到腾讯云执行器；只返回 SHA-256，不返回私钥内容'
    };
  }

  private async runSync(reason: string): Promise<void> {
    this.ensureProjects();
    if (!this.remoteConfigured()) {
      this.store.setRemote({ url: null, reachable: false, lastError: '远程 CI 未配置', lastSyncAt: now() });
      return;
    }
    const client = this.remote();
    let allowlist: CiAllowlistSnapshot;
    try {
      allowlist = await client.getAllowlist();
      this.store.setRemote({
        url: client.baseUrl,
        reachable: true,
        allowlistRevision: allowlist.revision,
        allowlistCount: allowlist.appids.length,
        lastError: null,
        attempts: 0,
        nextRetryAt: null
      });
    } catch (error) {
      this.registerSyncFailure(error);
      return;
    }

    const tombstones = this.store.tombstones();
    for (const tombstone of tombstones) {
      await this.processTombstone(client, tombstone);
    }

    let syncError: string | null = null;
    const liveTombstones = this.store.tombstones().map(item => item.appid);
    for (const record of this.store.projects()) {
      if (record.approval !== 'approved' || liveTombstones.includes(record.appid)) continue;
      if (!allowlist.appids.includes(record.appid)) {
        try {
          const result = await client.addAllowlist(record.appid, 'nas-ci-sync');
          allowlist = result.allowlist;
          this.store.patch(record.projectId, {
            remoteAllowed: true,
            allowlistRevision: allowlist.revision,
            lastSyncAt: now(),
            lastError: null,
            updatedAt: now()
          });
          this.audit('allowlist:sync', record.appid, record.projectId, 'nas-ci-sync', true, '远端白名单已增量添加');
        } catch (error) {
          const message = publicError(error);
          syncError = message;
          this.store.patch(record.projectId, { remoteAllowed: false, lastError: message, updatedAt: now() });
          this.audit('allowlist:sync', record.appid, record.projectId, 'nas-ci-sync', false, message);
          this.registerSyncFailure(error);
        }
      } else {
        this.store.patch(record.projectId, {
          remoteAllowed: true,
          allowlistRevision: allowlist.revision,
          lastSyncAt: now(),
          lastError: null,
          updatedAt: now()
        });
      }
    }

    for (const record of this.store.projects()) {
      if (record.approval !== 'approved') continue;
      this.store.patch(record.projectId, {
        remoteAllowed: allowlist.appids.includes(record.appid),
        allowlistRevision: allowlist.revision,
        lastSyncAt: now(),
        updatedAt: now()
      });
    }
    const extra = allowlist.appids.filter(appid => !this.store.projects().some(record => record.appid === appid && record.approval === 'approved'));
    const drift = extra.length ? `远端存在未由 NAS 当前项目授权的 AppID（不会自动清理）：${extra.join(',')}` : null;
    const lastError = syncError || drift;
    this.store.setRemote({
      url: client.baseUrl,
      reachable: true,
      allowlistRevision: allowlist.revision,
      allowlistCount: allowlist.appids.length,
      lastSyncAt: now(),
      lastError,
      attempts: lastError ? this.store.remote().attempts : 0,
      nextRetryAt: lastError ? this.store.remote().nextRetryAt : null
    });
    this.audit('allowlist:sync', '*', '-', 'nas-ci-sync', true, `同步完成（${reason}），远端 ${allowlist.appids.length} 个 AppID`);
  }

  private async processTombstone(client: RemoteCiClient, tombstone: CiTombstone): Promise<void> {
    let allowlistRemoved = tombstone.allowlistRemoved;
    let keyRemoved = tombstone.keyRemoved;
    let error: string | null = null;
    try {
      // 先删私钥：执行器会校验 AppID 仍在白名单，先移除白名单会导致删私钥 403。
      if (!keyRemoved) {
        await client.deleteKey(tombstone.appid, 'nas-ci-sync');
        keyRemoved = true;
      }
      if (!allowlistRemoved) {
        try {
          await client.removeAllowlist(tombstone.appid, 'nas-ci-sync');
          allowlistRemoved = true;
        } catch (removeError) {
          if (removeError instanceof RemoteCiError && removeError.status === 409 && removeError.code === 'E_ALLOWLIST_EMPTY') {
            allowlistRemoved = false;
            error = '执行器拒绝删除最后一个白名单 AppID';
          } else {
            throw removeError;
          }
        }
      }
    } catch (processError) {
      error = publicError(processError);
    }
    const attempts = error ? tombstone.attempts + 1 : tombstone.attempts;
    this.store.setTombstone({
      ...tombstone,
      allowlistRemoved,
      keyRemoved,
      lastError: error,
      attempts,
      nextRetryAt: error ? new Date(Date.now() + retryDelay(attempts)).toISOString() : null
    });
    if (error) {
      this.audit('ci:revoke', tombstone.appid, tombstone.projectId, 'nas-ci-sync', false, error);
    }
  }

  private async refreshRemoteFor(record: CiProjectSyncRecord): Promise<void> {
    if (!this.remoteConfigured()) return;
    const client = this.remote();
    try {
      const [allowlist, key] = await Promise.all([
        client.getAllowlist(),
        client.getKey(record.appid)
      ]);
      this.store.patch(record.projectId, {
        remoteAllowed: allowlist.appids.includes(record.appid),
        allowlistRevision: allowlist.revision,
        remoteKeySha256: key.keySha256,
        remoteKeyFingerprint: key.keyFingerprint,
        keyState: keyState(record.localKeySha256, key.keySha256, key.keyConfigured),
        lastSyncAt: now(),
        lastError: null,
        updatedAt: now()
      });
      this.store.setRemote({
        url: client.baseUrl,
        reachable: true,
        allowlistRevision: allowlist.revision,
        allowlistCount: allowlist.appids.length,
        lastSyncAt: now(),
        lastError: null,
        attempts: 0,
        nextRetryAt: null
      });
    } catch (error) {
      this.registerSyncFailure(error);
    }
  }

  private ensureProjects(): void {
    const seedAllowed = new Set(this.envAllowedAppids());
    for (const project of this.options.manager.list()) {
      const existing = this.store.get(project.id);
      const local = inspectProjectKey(project.path, project.appid);
      if (!existing) {
        const approval: CiApproval = !this.bootstrapped && this.store.fresh && seedAllowed.has(project.appid.toLowerCase())
          ? 'approved'
          : 'pending';
        this.store.upsert({
          projectId: project.id,
          appid: project.appid,
          approval,
          approvedAt: approval === 'approved' ? now() : null,
          approvedBy: approval === 'approved' ? 'legacy-env-seed' : null,
          revokedAt: null,
          localKeyPath: local.relativePath,
          localKeySha256: local.sha256,
          remoteKeySha256: null,
          remoteKeyFingerprint: null,
          remoteAllowed: null,
          allowlistRevision: null,
          keyState: keyState(local.sha256, null, false),
          lastSyncAt: null,
          lastError: local.error,
          updatedAt: now()
        });
        continue;
      }
      const appidChanged = existing.appid !== project.appid;
      const localChanged = existing.localKeySha256 !== local.sha256;
      if (appidChanged || localChanged || existing.localKeyPath !== local.relativePath) {
        const remoteSha = appidChanged ? null : existing.remoteKeySha256;
        this.store.patch(project.id, {
          appid: project.appid,
          ...(appidChanged
            ? {
                approval: 'pending' as CiApproval,
                approvedAt: null,
                approvedBy: null,
                revokedAt: null,
                remoteAllowed: null,
                remoteKeySha256: null,
                remoteKeyFingerprint: null
              }
            : {}),
          localKeyPath: local.relativePath,
          localKeySha256: local.sha256,
          keyState: keyState(local.sha256, remoteSha, Boolean(remoteSha)),
          lastError: local.error || (localChanged ? '项目私钥已变化，需要管理员重新确认同步' : existing.lastError),
          updatedAt: now()
        });
      }
    }
    this.bootstrapped = true;
  }

  private projectStatus(record: CiProjectSyncRecord): CiProjectStatus {
    const project = this.options.manager.get(record.projectId);
    const local = project ? inspectProjectKey(project.path, project.appid) : null;
    const localSha = local?.sha256 || record.localKeySha256;
    const remoteSha = record.remoteKeySha256;
    const updated = localSha !== record.localKeySha256
      ? this.store.patch(record.projectId, {
          localKeyPath: local?.relativePath || null,
          localKeySha256: localSha,
          keyState: keyState(localSha, remoteSha, Boolean(remoteSha)),
          lastError: local?.error || '项目私钥已变化，需要管理员重新确认同步',
          updatedAt: now()
        }) || record
      : record;
    const state = keyState(localSha, remoteSha, Boolean(remoteSha));
    const messages: string[] = [];
    if (updated.approval === 'pending') messages.push('待 NAS 管理员批准远程 CI');
    if (updated.approval === 'revoked') messages.push('远程 CI 授权已撤销');
    if (updated.approval === 'approved' && updated.remoteAllowed === false) messages.push('远端白名单尚未包含该 AppID');
    if (!localSha) messages.push(local?.error || '项目 .key 私钥未检测到');
    if (localSha && remoteSha && localSha !== remoteSha) messages.push('NAS 与远端私钥 SHA-256 不一致，需要重新确认同步');
    if (localSha && !remoteSha) messages.push('远端尚未配置私钥，需要管理员确认同步');
    if (updated.lastError) messages.push(updated.lastError);
    return {
      projectId: updated.projectId,
      name: project?.name || record.projectId,
      path: project?.path || '',
      appid: updated.appid,
      approval: updated.approval,
      approvedAt: updated.approvedAt,
      approvedBy: updated.approvedBy,
      localKey: {
        detected: Boolean(localSha),
        path: local?.relativePath || updated.localKeyPath,
        sha256: localSha,
        short: localSha ? localSha.slice(0, 12) : null,
        error: local?.error || null
      },
      remoteAuthorization: {
        allowed: updated.remoteAllowed,
        revision: updated.allowlistRevision,
        checkedAt: updated.lastSyncAt
      },
      remoteKey: {
        configured: remoteSha ? true : null,
        sha256: remoteSha,
        short: remoteSha ? remoteSha.slice(0, 12) : null,
        error: null
      },
      keyState: state,
      keyMatch: localSha && remoteSha ? localSha === remoteSha : null,
      lastSyncAt: updated.lastSyncAt,
      lastError: updated.lastError,
      messages
    };
  }

  private publicRemote(): CiRemoteState {
    const remote = this.store.remote();
    return {
      url: this.remoteUrl() || null,
      configured: this.remoteConfigured(),
      reachable: remote.reachable,
      allowlistRevision: remote.allowlistRevision,
      allowlistCount: remote.allowlistCount,
      lastSyncAt: remote.lastSyncAt,
      lastError: remote.lastError,
      nextRetryAt: remote.nextRetryAt,
      attempts: remote.attempts
    };
  }

  private candidates(): CiDashboard['candidates'] {
    try {
      return this.options.manager.discover().map(item => ({
        path: item.path,
        name: item.name,
        appid: item.appid,
        added: item.added,
        projectId: item.id
      }));
    } catch {
      return [];
    }
  }

  private markKeySynced(record: CiProjectSyncRecord, localSha: string, remoteSha: string | null): void {
    this.store.patch(record.projectId, {
      localKeySha256: localSha,
      remoteKeySha256: remoteSha,
      remoteKeyFingerprint: remoteSha ? remoteSha.slice(0, 12) : null,
      keyState: 'synced',
      lastSyncAt: now(),
      lastError: null,
      updatedAt: now()
    });
  }

  private registerSyncFailure(error: unknown): void {
    const current = this.store.remote();
    const attempts = current.attempts + 1;
    const message = publicError(error);
    this.store.setRemote({
      reachable: false,
      lastError: message,
      attempts,
      nextRetryAt: new Date(Date.now() + retryDelay(attempts)).toISOString()
    });
    this.audit('ci:sync', '*', '-', 'nas-ci-sync', false, message);
  }

  private retryDue(): boolean {
    const remote = this.store.remote();
    if (!remote.nextRetryAt) return true;
    return Date.parse(remote.nextRetryAt) <= Date.now();
  }

  private onConfigChange(): void {
    this.ensureProjects();
    if (this.autoSyncEnabled) {
      void this.syncNow('config-change').catch(() => undefined);
    }
  }

  private mustRecord(projectId: string): CiProjectSyncRecord {
    const record = this.store.get(projectId);
    if (!record) throw new Error(`项目不存在：${projectId}`);
    return record;
  }

  private envAllowedAppids(): string[] {
    return String(this.env.WXA_WECHAT_CI_ALLOWED_APPIDS || '')
      .split(',')
      .map(item => item.trim().toLowerCase())
      .filter(item => isValidAppId(item));
  }

  private remoteConfigured(): boolean {
    if (this.injectedRemote) return true;
    return Boolean(this.remoteUrl() && String(this.env.WXA_WECHAT_CI_REMOTE_TOKEN || '').trim());
  }

  private remoteUrl(): string {
    return String(this.injectedRemote?.baseUrl || this.env.WXA_WECHAT_CI_REMOTE_URL || '').trim();
  }

  private remote(): RemoteCiClient {
    if (this.injectedRemote) return this.injectedRemote;
    const url = this.remoteUrl();
    const token = String(this.env.WXA_WECHAT_CI_REMOTE_TOKEN || '').trim();
    if (!url) throw new RemoteCiError('E_CI_CONFIG', '远程 CI 未配置 WXA_WECHAT_CI_REMOTE_URL', 500);
    if (!token) throw new RemoteCiError('E_CI_CONFIG', '远程 CI 未配置 WXA_WECHAT_CI_REMOTE_TOKEN', 500);
    return new RemoteCiClient({ baseUrl: url, token, timeoutMs: 10_000 });
  }

  private audit(action: string, appid: string, projectId: string, actor: string | null | undefined, ok: boolean, message: string): void {
    try {
      const record = {
        time: now(),
        actor: actor || null,
        action,
        appid,
        projectId,
        ok,
        message
      };
      const file = path.join(this.auditDir, `audit-${new Date().toISOString().slice(0, 10)}.jsonl`);
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {
      // 审计失败不改变同步结果；真实操作仍有一次性授权和远端白名单
    }
  }
}

function keyState(localSha: string | null, remoteSha: string | null, remoteExists: boolean): CiKeyState {
  if (!localSha) return 'missing';
  if (!remoteExists || !remoteSha) return 'pending';
  return localSha === remoteSha ? 'synced' : 'mismatch';
}

function retryDelay(attempts: number): number {
  return RETRY_DELAYS_MS[Math.min(RETRY_DELAYS_MS.length - 1, Math.max(0, attempts - 1))];
}

function publicError(error: unknown): string {
  if (error instanceof RemoteCiError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

function emptyKey(appid: string): CiKeyStatus {
  return {
    appid,
    keyConfigured: false,
    keyFingerprint: null,
    keySha256: null,
    allowed: false,
    keyError: '没有配置上传私钥'
  };
}
