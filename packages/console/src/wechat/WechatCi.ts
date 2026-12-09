import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import * as ci from 'miniprogram-ci';
import QRCode from 'qrcode';
import {
  DEFAULT_ARCHIVE_LIMITS,
  RemoteCiClient,
  RemoteCiError,
  buildUploadPackage,
  isTerminalStatus,
  isValidAppId,
  redactText,
  sanitizeActor,
  sanitizeDesc,
  sanitizeVersion,
  type CiTask,
  type CiTaskStatus,
  type CiKeyStatus,
  type CiQueueStatus,
  type CiDiskStatus
} from '@open-wxa/wxa-ci-runner';
import type { ProjectManager } from '../projects/ProjectManager';
import { now } from '../shared/types';
import { inspectProjectKey } from './projectKey';

export interface WechatPreviewOptions {
  desc?: string;
  version?: string;
  /** true 且 WXA_WECHAT_CI_ENABLE=1 时才走真实微信 CI；默认 dry-run */
  real?: boolean;
  confirm?: boolean;
  /** 工作台确认后由 NAS 服务端签发的一次性授权 */
  authorizationId?: string;
  actor?: string | null;
  ip?: string;
}

export interface WechatUploadOptions {
  version: string;
  desc: string;
  real?: boolean;
  confirm?: boolean;
  authorizationId?: string;
  actor?: string | null;
  ip?: string;
}

export interface WechatAuthorizationInput {
  action: 'preview' | 'upload';
  version?: string;
  desc?: string;
}

export interface WechatAuthorization {
  id: string;
  projectId: string;
  appid: string;
  action: 'preview' | 'upload';
  version?: string;
  desc?: string;
  expiresAt: string;
}

export interface WechatHistoryItem {
  id: string;
  appid: string;
  projectId: string;
  action: 'preview' | 'upload';
  mode: 'dry-run' | 'real' | 'remote';
  status?: CiTaskStatus;
  taskId?: string;
  ok: boolean;
  version?: string;
  desc?: string;
  at: string;
  updatedAt?: string;
  size?: number;
  error?: string;
  qrcode?: boolean;
  percent?: number;
  message?: string;
  source?: 'local' | 'remote';
}

export interface WechatRemoteStatus {
  configured: boolean;
  reachable: boolean;
  url?: string;
  version?: string;
  uploadEnabled?: boolean;
  queue?: CiQueueStatus;
  disk?: CiDiskStatus;
  key?: CiKeyStatus;
  error?: string;
}

export interface WechatStatus {
  projectId: string;
  appid: string;
  /** 实际生效模式；未启用时为 dry-run */
  mode: 'dry-run' | 'local' | 'remote';
  configuredMode: 'local' | 'remote';
  uploadEnabled: boolean;
  authorizationRequired: boolean;
  appidAllowed: boolean;
  keyConfigured: boolean;
  keyFingerprint: string | null;
  projectValid: boolean;
  projectError?: string;
  remote?: WechatRemoteStatus;
}

export interface WechatKeySyncResult {
  ok: true;
  appid: string;
  keyFingerprint: string;
  keySha256: string;
  remoteKeySha256: string | null;
  skipped: boolean;
  keyConfigured: true;
  message: string;
}

export interface WechatCiOptions {
  env?: NodeJS.ProcessEnv;
  remoteClient?: RemoteCiClient;
  authorizationTtlMs?: number;
  /** 自动同步模式下由 NAS CiSyncService 提供的管理员批准状态 */
  approvals?: { isApproved(appid: string): boolean };
}

interface PendingAuthorization extends WechatAuthorization {
  used: boolean;
}

interface RealRequest {
  action: 'preview' | 'upload';
  version?: string;
  desc?: string;
  confirm?: boolean;
  authorizationId?: string;
  actor?: string | null;
  ip?: string;
}

const DEFAULT_AUTHORIZATION_TTL_MS = 2 * 60_000;

/**
 * 微信官方 CI 封装：只使用官方 miniprogram-ci，不自行实现上传协议。
 *
 * - local：NAS 进程直接运行 miniprogram-ci。
 * - remote：NAS 打包后交给腾讯云 `wechat-ci-runner`，私钥只在腾讯云。
 * - dry-run：默认模式，只生成流程演示二维码，不访问微信服务器。
 *
 * 远程任务历史、结果和二维码统一保存在 NAS；腾讯云只保留运行期内存任务。
 * 私钥路径/内容不会进入日志、审计、前端响应或 MCP 结果；只返回指纹。
 */
export class WechatCi {
  private readonly env: NodeJS.ProcessEnv;
  private readonly keyDir: string;
  private readonly historyFile: string;
  private readonly auditDir: string;
  private readonly packageRoot: string;
  private readonly qrcodeDir: string;
  private readonly injectedRemote?: RemoteCiClient;
  private readonly approvals?: { isApproved(appid: string): boolean };
  private readonly authorizationTtlMs: number;
  private readonly authorizations = new Map<string, PendingAuthorization>();
  private readonly progress = new Map<string, { action: string; message: string; percent: number; at: string; taskId?: string; status?: string }>();

  constructor(
    private readonly manager: ProjectManager,
    private readonly dataDir: string,
    options: WechatCiOptions = {}
  ) {
    this.env = options.env || process.env;
    this.injectedRemote = options.remoteClient;
    this.approvals = options.approvals;
    this.authorizationTtlMs = options.authorizationTtlMs || DEFAULT_AUTHORIZATION_TTL_MS;
    this.keyDir = path.resolve(this.env.WXA_WECHAT_KEY_DIR || path.join(dataDir, 'wechat', 'keys'));
    this.historyFile = path.join(dataDir, 'wechat', 'history.json');
    this.auditDir = path.join(dataDir, 'wechat', 'audit');
    this.packageRoot = path.join(dataDir, 'wechat', 'packages');
    this.qrcodeDir = path.join(dataDir, 'wechat', 'qrcodes');
    for (const dir of [this.keyDir, path.dirname(this.historyFile), this.auditDir, this.packageRoot, this.qrcodeDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  configuredMode(): 'local' | 'remote' {
    return String(this.env.WXA_WECHAT_CI_MODE || '').toLowerCase() === 'remote' ? 'remote' : 'local';
  }

  private enabled(): boolean {
    return this.env.WXA_WECHAT_CI_ENABLE === '1';
  }

  private activeMode(): 'dry-run' | 'local' | 'remote' {
    return this.enabled() ? this.configuredMode() : 'dry-run';
  }

  private allowedAppids(): string[] {
    return String(this.env.WXA_WECHAT_CI_ALLOWED_APPIDS || '')
      .split(',')
      .map(item => item.trim().toLowerCase())
      .filter(Boolean);
  }

  private autoSync(): boolean {
    return this.env.WXA_CI_AUTO_SYNC === '1' && Boolean(this.approvals);
  }

  private isAppidAllowed(appid: string): boolean {
    if (!isValidAppId(appid)) return false;
    if (this.autoSync()) return this.approvals!.isApproved(appid);
    return this.allowedAppids().includes(appid.toLowerCase());
  }

  async status(projectId: string): Promise<WechatStatus> {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    const appid = project.appid;
    const configuredMode = this.configuredMode();
    const mode = this.activeMode();

    let projectValid = false;
    let projectError: string | undefined;
    try {
      this.validateProject(projectId);
      projectValid = true;
    } catch (error) {
      projectError = this.publicError(error);
    }

    let keyConfigured = false;
    let keyFingerprint: string | null = null;
    let remote: WechatRemoteStatus | undefined;

    if (configuredMode === 'remote') {
      remote = { configured: true, reachable: false, url: this.env.WXA_WECHAT_CI_REMOTE_URL || undefined };
      try {
        const client = this.remote();
        const remoteStatus = await client.status(appid);
        const key = remoteStatus.key;
        keyConfigured = Boolean(key?.keyConfigured);
        keyFingerprint = key?.keyFingerprint || null;
        remote = {
          configured: true,
          reachable: true,
          url: client.baseUrl,
          version: remoteStatus.version,
          uploadEnabled: remoteStatus.uploadEnabled,
          queue: remoteStatus.queue,
          disk: remoteStatus.disk,
          key,
          error: key?.keyError
        };
      } catch (error) {
        remote.error = this.publicError(error);
      }
    } else {
      const localKey = this.localKeyStatus(appid);
      keyConfigured = localKey.configured;
      keyFingerprint = localKey.fingerprint;
    }

    return {
      projectId,
      appid,
      mode,
      configuredMode,
      uploadEnabled: this.enabled() && (configuredMode === 'local' || remote?.uploadEnabled === true),
      authorizationRequired: true,
      appidAllowed: this.isAppidAllowed(appid),
      keyConfigured,
      keyFingerprint,
      projectValid,
      projectError,
      ...(remote ? { remote } : {})
    };
  }

  /** 工作台用户确认后签发一次性授权；普通 MCP 工具不暴露这个入口。 */
  createAuthorization(
    projectId: string,
    input: WechatAuthorizationInput,
    context: { actor?: string | null; ip?: string } = {}
  ): WechatAuthorization {
    const project = this.validateProject(projectId);
    this.assertStaticRealGates(project.appid);
    if (input.action !== 'preview' && input.action !== 'upload') throw new Error('授权 action 必须是 preview 或 upload');
    const version = input.version ? sanitizeVersion(input.version) : undefined;
    const desc = input.desc ? sanitizeDesc(input.desc) : undefined;
    if (input.action === 'upload' && (!version || !desc)) throw new Error('上传开发版本需要 version 和 desc');
    this.sweepAuthorizations();
    const authorization: PendingAuthorization = {
      id: crypto.randomBytes(18).toString('base64url'),
      projectId,
      appid: project.appid,
      action: input.action,
      version,
      desc,
      expiresAt: new Date(Date.now() + this.authorizationTtlMs).toISOString(),
      used: false
    };
    this.authorizations.set(authorization.id, authorization);
    this.audit({
      action: `authorize:${input.action}`,
      appid: project.appid,
      projectId,
      ip: context.ip,
      actor: sanitizeActor(context.actor),
      ok: true,
      message: '工作台确认后签发一次性任务授权'
    });
    return this.publicAuthorization(authorization);
  }

  /**
   * 管理员把项目 `.key/private.<appid>.key` 同步到腾讯云执行器。
   * 私钥只在 NAS 内存中短暂存在，经 Tailscale 发送；不落库、不写日志、不返回前端。
   */
  async syncKey(
    projectId: string,
    context: { actor?: string | null; ip?: string; expectedKeySha256?: string } = {}
  ): Promise<WechatKeySyncResult> {
    const project = this.validateProject(projectId);
    if (this.configuredMode() !== 'remote') {
      throw new Error('只有 WXA_WECHAT_CI_MODE=remote 时才能同步私钥到腾讯云执行器');
    }
    this.assertStaticRealGates(project.appid);
    const actor = sanitizeActor(context.actor);
    let local: ReturnType<typeof inspectProjectKey>;
    try {
      local = inspectProjectKey(project.path, project.appid, { content: true });
      if (!local.detected || !('content' in local) || !local.sha256) throw new Error(local.error || '没有找到项目私钥');
    } catch (error) {
      const message = this.publicError(error);
      this.audit({
        action: 'key:sync',
        appid: project.appid,
        projectId,
        ip: context.ip,
        actor,
        ok: false,
        message
      });
      throw new Error(`读取项目私钥失败：${message}`);
    }
    if (context.expectedKeySha256 && context.expectedKeySha256 !== local.sha256) {
      const message = '项目私钥已变化；请刷新状态并重新确认后再同步';
      this.audit({ action: 'key:sync', appid: project.appid, projectId, ip: context.ip, actor, ok: false, message });
      throw new Error(message);
    }
    try {
      const client = this.remote();
      const current = await client.getKey(project.appid);
      if (current.keyConfigured && current.keySha256 === local.sha256) {
        this.audit({
          action: 'key:sync',
          appid: project.appid,
          projectId,
          ip: context.ip,
          actor,
          ok: true,
          message: `私钥 SHA-256 一致，跳过发送：${local.sha256.slice(0, 12)}`
        });
        return {
          ok: true,
          appid: project.appid,
          keyFingerprint: local.short || '',
          keySha256: local.sha256,
          remoteKeySha256: current.keySha256,
          skipped: true,
          keyConfigured: true,
          message: 'NAS 与远端私钥 SHA-256 一致，未重复发送'
        };
      }
      if (current.keyConfigured && !context.expectedKeySha256) {
        throw new Error('远端已有不同的私钥；请刷新状态并确认指纹变化后再同步');
      }
      const key = await client.installKey(project.appid, local.content, actor || undefined, { replaceExisting: true });
      if (!key.keyConfigured || !key.keySha256) throw new Error('执行器没有确认私钥已安装');
      if (key.keySha256 !== local.sha256) {
        throw new Error('执行器返回的私钥 SHA-256 与 NAS 不一致；未标记为同步成功');
      }
      this.audit({
        action: 'key:sync',
        appid: project.appid,
        projectId,
        ip: context.ip,
        actor,
        ok: true,
        message: `私钥已同步到远程执行器，SHA-256 ${key.keySha256.slice(0, 12)}`
      });
      return {
        ok: true,
        appid: project.appid,
        keyFingerprint: key.keyFingerprint || local.short || '',
        keySha256: local.sha256,
        remoteKeySha256: key.keySha256,
        skipped: false,
        keyConfigured: true,
        message: '私钥已同步到腾讯云执行器；只返回 SHA-256，不返回私钥内容'
      };
    } catch (error) {
      const message = this.publicError(error);
      this.audit({
        action: 'key:sync',
        appid: project.appid,
        projectId,
        ip: context.ip,
        actor,
        ok: false,
        message
      });
      throw new Error(`同步私钥到远程执行器失败：${message}`);
    }
  }

  async preview(projectId: string, options: WechatPreviewOptions = {}): Promise<Record<string, unknown>> {
    const project = this.validateProject(projectId);
    if (!options.real) {
      const payload = JSON.stringify({
        type: 'wxa-runner-wechat-preview-dry-run',
        appid: project.appid,
        desc: options.desc || 'dry-run',
        at: now()
      });
      const dataUrl = await QRCode.toDataURL(payload, { margin: 1, width: 320 });
      const record = this.record({ projectId, appid: project.appid, action: 'preview', mode: 'dry-run', ok: true, desc: options.desc });
      return {
        ok: true,
        dryRun: true,
        mode: 'dry-run',
        appid: project.appid,
        qrcodeDataUrl: dataUrl,
        message: 'dry-run：未调用微信服务器',
        history: record
      };
    }

    const desc = options.desc ? sanitizeDesc(options.desc) : undefined;
    const version = options.version ? sanitizeVersion(options.version) : undefined;
    this.assertRealAllowed(project.appid, { ...options, action: 'preview', version, desc });
    const actor = sanitizeActor(options.actor);
    if (this.activeMode() === 'remote') {
      return this.remoteSubmit(project, { action: 'preview', version, desc, actor, ip: options.ip });
    }
    return this.localPreview(project, { desc, version, actor, ip: options.ip });
  }

  async upload(projectId: string, options: WechatUploadOptions): Promise<Record<string, unknown>> {
    const project = this.validateProject(projectId);
    const version = sanitizeVersion(options.version);
    const desc = sanitizeDesc(options.desc);
    if (!options.real) {
      const record = this.record({
        projectId, appid: project.appid, action: 'upload', mode: 'dry-run', ok: true, version, desc
      });
      return {
        ok: true,
        dryRun: true,
        mode: 'dry-run',
        uploaded: false,
        appid: project.appid,
        version,
        desc,
        message: 'dry-run：未上传。真实上传需要工作台确认并签发一次性授权、AppID 白名单和私钥；不会自动提交审核或发布',
        history: record
      };
    }

    this.assertRealAllowed(project.appid, { ...options, action: 'upload', version, desc });
    const actor = sanitizeActor(options.actor);
    if (this.activeMode() === 'remote') {
      return this.remoteSubmit(project, { action: 'upload', version, desc, actor, ip: options.ip });
    }
    return this.localUpload(project, { version, desc, actor, ip: options.ip });
  }

  async history(projectId: string): Promise<WechatHistoryItem[]> {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    const records = this.readHistory().filter(item => item.appid === project.appid);
    if (this.configuredMode() === 'remote') {
      for (const item of records.filter(entry => entry.source === 'remote' && entry.status && !isTerminalStatus(entry.status)).slice(0, 10)) {
        await this.refreshRemoteRecord(item);
      }
    }
    return this.readHistory()
      .filter(item => item.appid === project.appid)
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .slice(0, 50);
  }

  async progress_(projectId: string): Promise<Record<string, unknown> | null> {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    if (this.configuredMode() === 'remote') {
      const active = this.readHistory().find(item =>
        item.appid === project.appid && item.source === 'remote' && item.status && !isTerminalStatus(item.status)
      );
      if (active?.taskId) {
        await this.refreshRemoteRecord(active);
        const current = this.findRecord(project.appid, active.taskId) || active;
        return {
          action: current.action,
          message: current.message || current.error || current.status,
          percent: current.percent || 0,
          at: current.updatedAt || current.at,
          taskId: current.taskId,
          status: current.status,
          error: current.error || null
        };
      }
    }
    return this.progress.get(projectId) || null;
  }

  async tasks(projectId: string, limit = 50): Promise<CiTask[]> {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    if (this.configuredMode() === 'remote') {
      const active = this.readHistory().filter(item =>
        item.appid === project.appid && item.source === 'remote' && item.status && !isTerminalStatus(item.status)
      );
      for (const item of active.slice(0, 10)) await this.refreshRemoteRecord(item);
    }
    return this.readHistory()
      .filter(item => item.appid === project.appid && item.source === 'remote' && item.taskId)
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .slice(0, limit)
      .map(item => this.toCiTask(item));
  }

  async task(projectId: string, taskId: string): Promise<CiTask> {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    if (this.configuredMode() !== 'remote') throw new Error('当前不是远程 CI 模式，没有远程任务');
    let record = this.findRecord(project.appid, taskId);
    if (!record) throw new Error(`任务不存在：${taskId}`);
    if (record.status && !isTerminalStatus(record.status)) record = await this.refreshRemoteRecord(record);
    return this.toCiTask(record);
  }

  async taskQrcode(projectId: string, taskId: string): Promise<Buffer> {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    let record = this.findRecord(project.appid, taskId);
    if (!record) throw new Error(`任务不存在：${taskId}`);
    const localFile = path.join(this.qrcodeDir, `${taskId}.png`);
    if (fs.existsSync(localFile)) return fs.readFileSync(localFile);
    if (record.status && !isTerminalStatus(record.status)) record = await this.refreshRemoteRecord(record);
    if (fs.existsSync(localFile)) return fs.readFileSync(localFile);
    if (record.status !== 'success' || record.action !== 'preview') throw new Error('该任务没有可用的预览二维码');
    const image = await this.remote().qrcode(taskId);
    fs.writeFileSync(localFile, image, { mode: 0o600 });
    this.updateRecord(project.appid, taskId, { qrcode: true, updatedAt: now() });
    return image;
  }

  private async localPreview(
    project: NonNullable<ReturnType<ProjectManager['get']>>,
    options: { desc?: string; version?: string; actor?: string | null; ip?: string }
  ): Promise<Record<string, unknown>> {
    const keyFile = this.requireKey(project.appid);
    const outDir = path.join(this.dataDir, 'wechat', 'qrcodes');
    fs.mkdirSync(outDir, { recursive: true });
    const qrcodePath = path.join(outDir, `${project.appid}-${Date.now()}.png`);
    const work = this.workDir();
    this.setProgress(project.id, 'preview', '打包并准备微信预览', 1);
    try {
      const built = await buildUploadPackage({
        projectRoot: project.path,
        appid: project.appid,
        outFile: path.join(work, 'package.tgz'),
        workDir: work,
        limits: this.archiveLimits()
      });
      this.setProgress(project.id, 'preview', '开始生成微信预览二维码', 5);
      const instance = this.projectInstance(built.stagingDir, project.appid, keyFile);
      await ci.preview({
        project: instance,
        desc: options.desc || 'wxa-runner preview',
        version: options.version || 'preview',
        setting: { es6: true, minify: true, autoPrefixWXSS: true },
        qrcodeFormat: 'image',
        qrcodeOutputDest: qrcodePath,
        onProgressUpdate: (event: any) => this.setProgress(project.id, 'preview', String(event?.message || event?._msg || '生成中'), Number(event?._msg?.percent) || 0)
      });
      const dataUrl = `data:image/png;base64,${fs.readFileSync(qrcodePath).toString('base64')}`;
      this.setProgress(project.id, 'preview', '二维码已生成', 100);
      const record = this.record({ projectId: project.id, appid: project.appid, action: 'preview', mode: 'real', ok: true, desc: options.desc });
      this.audit({ action: 'preview', appid: project.appid, projectId: project.id, ip: options.ip, actor: options.actor, ok: true, message: '本地 miniprogram-ci 预览成功' });
      return { ok: true, dryRun: false, mode: 'local', appid: project.appid, qrcodeDataUrl: dataUrl, warnings: built.warnings, history: record };
    } catch (error) {
      const message = this.publicError(error);
      this.setProgress(project.id, 'preview', '生成失败', 0);
      this.record({ projectId: project.id, appid: project.appid, action: 'preview', mode: 'real', ok: false, desc: options.desc, error: message });
      this.audit({ action: 'preview', appid: project.appid, projectId: project.id, ip: options.ip, actor: options.actor, ok: false, message });
      throw new Error(`微信预览二维码生成失败：${message}`);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  private async localUpload(
    project: NonNullable<ReturnType<ProjectManager['get']>>,
    options: { version: string; desc: string; actor?: string | null; ip?: string }
  ): Promise<Record<string, unknown>> {
    const keyFile = this.requireKey(project.appid);
    const work = this.workDir();
    this.setProgress(project.id, 'upload', '打包并准备上传', 1);
    try {
      const built = await buildUploadPackage({
        projectRoot: project.path,
        appid: project.appid,
        outFile: path.join(work, 'package.tgz'),
        workDir: work,
        limits: this.archiveLimits()
      });
      const instance = this.projectInstance(built.stagingDir, project.appid, keyFile);
      this.setProgress(project.id, 'upload', '开始上传', 5);
      const result = await ci.upload({
        project: instance,
        version: options.version,
        desc: options.desc,
        setting: { es6: true, minify: true, autoPrefixWXSS: true },
        onProgressUpdate: (event: any) => this.setProgress(project.id, 'upload', String(event?.message || event?._msg || '上传中'), Number(event?._msg?.percent) || 0)
      });
      const size = Number((result as any)?.size) || built.compressedBytes;
      this.setProgress(project.id, 'upload', '上传完成（开发版本）', 100);
      const record = this.record({
        projectId: project.id, appid: project.appid, action: 'upload', mode: 'real', ok: true,
        version: options.version, desc: options.desc, size
      });
      this.audit({ action: 'upload', appid: project.appid, projectId: project.id, ip: options.ip, actor: options.actor, ok: true, message: '本地 miniprogram-ci 上传开发版本成功' });
      return {
        ok: true,
        dryRun: false,
        mode: 'local',
        uploaded: true,
        published: false,
        appid: project.appid,
        version: options.version,
        desc: options.desc,
        size,
        warnings: built.warnings,
        message: '已上传为微信开发版本，不等于正式发布；未提交审核、未设置体验版',
        history: record
      };
    } catch (error) {
      const message = this.publicError(error);
      this.setProgress(project.id, 'upload', '上传失败', 0);
      this.record({
        projectId: project.id, appid: project.appid, action: 'upload', mode: 'real', ok: false,
        version: options.version, desc: options.desc, error: message
      });
      this.audit({ action: 'upload', appid: project.appid, projectId: project.id, ip: options.ip, actor: options.actor, ok: false, message });
      throw new Error(`微信上传失败：${message}`);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  private async remoteSubmit(
    project: NonNullable<ReturnType<ProjectManager['get']>>,
    options: { action: 'preview' | 'upload'; version?: string; desc?: string; actor?: string | null; ip?: string }
  ): Promise<Record<string, unknown>> {
    const work = this.workDir();
    this.setProgress(project.id, options.action, '正在生成可上传产物', 2);
    try {
      const built = await buildUploadPackage({
        projectRoot: project.path,
        appid: project.appid,
        outFile: path.join(work, 'package.tgz'),
        workDir: work,
        limits: this.archiveLimits()
      });
      this.setProgress(project.id, options.action, '正在上传到远程执行器', 10);
      const submitted = await this.remote().submitTask({
        appid: project.appid,
        action: options.action,
        version: options.version,
        desc: options.desc,
        packagePath: path.join(work, 'package.tgz'),
        sha256: built.sha256,
        bytes: built.compressedBytes,
        files: built.files,
        actor: options.actor || undefined
      });
      const record = this.upsertRemoteRecord(project.id, submitted.task);
      this.setProgress(project.id, options.action, submitted.deduplicated ? '远程已有相同任务' : '远程任务已进入队列', 12, submitted.task.id, submitted.task.status);
      this.audit({
        action: options.action,
        appid: project.appid,
        projectId: project.id,
        taskId: submitted.task.id,
        ip: options.ip,
        actor: options.actor,
        ok: true,
        message: submitted.deduplicated ? '命中远程相同任务防护' : '已提交远程执行器'
      });
      const qrcodeUrl = options.action === 'preview' ? `/api/projects/${project.id}/wechat/tasks/${submitted.task.id}/qrcode` : undefined;
      return {
        ok: true,
        dryRun: false,
        mode: 'remote',
        queued: true,
        uploaded: false,
        published: false,
        appid: project.appid,
        version: options.version,
        desc: options.desc,
        task: submitted.task,
        taskId: submitted.task.id,
        deduplicated: submitted.deduplicated,
        qrcodeUrl,
        warnings: built.warnings,
        history: record,
        message: options.action === 'preview'
          ? '已提交远程执行器生成预览二维码；二维码生成后通过任务二维码接口获取'
          : '已提交远程执行器上传微信开发版本；任务成功后也只代表开发版本，不等于体验版或正式发布'
      };
    } catch (error) {
      const message = this.publicError(error);
      this.setProgress(project.id, options.action, `提交失败：${message}`, 0);
      this.audit({
        action: options.action,
        appid: project.appid,
        projectId: project.id,
        ip: options.ip,
        actor: options.actor,
        ok: false,
        message
      });
      throw new Error(`提交远程微信 CI 失败：${message}`);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  private async refreshRemoteRecord(record: WechatHistoryItem): Promise<WechatHistoryItem> {
    if (!record.taskId || record.source !== 'remote' || (record.status && isTerminalStatus(record.status))) return record;
    try {
      const task = await this.remote().getTask(record.taskId);
      let qrcode = record.qrcode;
      if (task.status === 'success' && task.action === 'preview' && task.result?.qrcode && !qrcode) {
        try {
          const image = await this.remote().qrcode(task.id);
          fs.writeFileSync(path.join(this.qrcodeDir, `${task.id}.png`), image, { mode: 0o600 });
          qrcode = true;
        } catch {
          // 二维码可能短暂不可用；保留任务成功状态，下次刷新再取
        }
      }
      return this.updateRecord(record.appid, record.taskId, {
        status: task.status,
        ok: task.status === 'success',
        size: task.result?.size || task.package?.bytes || record.size,
        error: task.error?.message,
        qrcode,
        percent: task.progress.percent,
        message: task.progress.message,
        updatedAt: task.finishedAt || task.startedAt || task.updatedAt || now()
      });
    } catch (error) {
      const remoteError = error instanceof RemoteCiError ? error : null;
      if (remoteError && (remoteError.status === 404 || remoteError.code === 'E_TASK_NOT_FOUND')) {
        return this.updateRecord(record.appid, record.taskId, {
          status: 'interrupted',
          ok: false,
          error: '远程执行器已重启或任务不存在，结果未知；不会自动重试上传，请重新发起',
          message: '远程任务中断或结果未知',
          updatedAt: now()
        });
      }
      return this.updateRecord(record.appid, record.taskId, {
        error: `远程状态查询失败：${this.publicError(error)}`,
        updatedAt: now()
      });
    }
  }

  private remote(): RemoteCiClient {
    if (this.injectedRemote) return this.injectedRemote;
    const url = String(this.env.WXA_WECHAT_CI_REMOTE_URL || '').trim();
    const token = String(this.env.WXA_WECHAT_CI_REMOTE_TOKEN || '').trim();
    if (!url) throw new RemoteCiError('E_CI_CONFIG', '远程 CI 未配置 WXA_WECHAT_CI_REMOTE_URL', 500);
    if (!token) throw new RemoteCiError('E_CI_CONFIG', '远程 CI 未配置 WXA_WECHAT_CI_REMOTE_TOKEN', 500);
    return new RemoteCiClient({ baseUrl: url, token, timeoutMs: this.remoteTimeout() });
  }

  private remoteTimeout(): number {
    const raw = Number(this.env.WXA_WECHAT_CI_REMOTE_TIMEOUT_MS || 0);
    if (!Number.isFinite(raw) || raw < 1000) return 10_000;
    return Math.min(120_000, Math.floor(raw));
  }

  private validateProject(projectId: string) {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    if (!isValidAppId(project.appid)) throw new Error(`appid 不合法：${project.appid || '空'}`);
    const configFile = path.join(project.path, 'project.config.json');
    if (!fs.existsSync(configFile)) throw new Error('缺少 project.config.json');
    if (!fs.existsSync(path.join(project.projectPath, 'app.json'))) throw new Error('缺少 app.json');
    let config: any;
    try {
      config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    } catch (error) {
      throw new Error(`project.config.json 不是合法 JSON：${(error as Error).message}`);
    }
    if (config.appid && String(config.appid).toLowerCase() !== project.appid.toLowerCase()) {
      throw new Error(`appid 不一致：配置 ${config.appid}，项目 ${project.appid}`);
    }
    return project;
  }

  private projectInstance(projectPath: string, appid: string, keyFile: string) {
    return new ci.Project({
      appid,
      type: 'miniProgram',
      projectPath,
      privateKeyPath: keyFile,
      ignores: ['node_modules/**/*', 'test/**/*', 'tests/**/*']
    });
  }

  /** 真实操作的静态门禁：总开关 + AppID 白名单 + 远程配置；一次性授权在 assertRealAllowed 中校验。 */
  private assertStaticRealGates(appid: string): void {
    if (!this.enabled()) {
      throw new Error('真实微信 CI 未启用：设置 WXA_WECHAT_CI_ENABLE=1 后再调用');
    }
    if (this.autoSync()) {
      if (!this.approvals!.isApproved(appid)) {
        throw new Error(`AppID 尚未在 NAS 工作台批准远程 CI：${appid}`);
      }
    } else {
      const allowed = this.allowedAppids();
      if (!allowed.length) throw new Error('未配置 WXA_WECHAT_CI_ALLOWED_APPIDS；真实操作必须显式限制 AppID');
      if (!allowed.includes(appid.toLowerCase())) throw new Error(`AppID 不在真实操作白名单：${appid}`);
    }
    if (this.configuredMode() === 'remote') {
      if (!String(this.env.WXA_WECHAT_CI_REMOTE_URL || '').trim()) throw new Error('远程 CI 未配置 WXA_WECHAT_CI_REMOTE_URL');
      if (!String(this.env.WXA_WECHAT_CI_REMOTE_TOKEN || '').trim()) throw new Error('远程 CI 未配置 WXA_WECHAT_CI_REMOTE_TOKEN');
    }
  }

  /**
   * 真实操作需要管理员在 NAS 工作台确认后签发的一次性授权。
   * 任意 MCP 请求没有工作台签发的一次性授权，无法绕过确认流程。
   */
  private assertRealAllowed(appid: string, context: RealRequest): void {
    this.assertStaticRealGates(appid);
    if (context.confirm !== true) throw new Error('真实操作需要管理员在工作台确认');
    this.consumeAuthorization(appid, context);
  }

  private consumeAuthorization(appid: string, context: RealRequest): void {
    const id = String(context.authorizationId || '').trim();
    if (!id) throw new Error('缺少一次性任务授权；请在工作台确认后重试');
    const authorization = this.authorizations.get(id);
    if (!authorization || authorization.used || Date.parse(authorization.expiresAt) <= Date.now()) {
      throw new Error('一次性任务授权无效或已过期；请在工作台重新确认');
    }
    if (
      authorization.appid.toLowerCase() !== appid.toLowerCase() ||
      authorization.action !== context.action ||
      (authorization.version || '') !== (context.version || '') ||
      (authorization.desc || '') !== (context.desc || '')
    ) {
      throw new Error('一次性任务授权与本次操作不匹配；请在工作台重新确认');
    }
    authorization.used = true;
    this.authorizations.delete(id);
  }

  private sweepAuthorizations(): void {
    const nowMs = Date.now();
    for (const [id, authorization] of this.authorizations) {
      if (authorization.used || Date.parse(authorization.expiresAt) <= nowMs) this.authorizations.delete(id);
    }
  }

  private publicAuthorization(authorization: PendingAuthorization): WechatAuthorization {
    return {
      id: authorization.id,
      projectId: authorization.projectId,
      appid: authorization.appid,
      action: authorization.action,
      version: authorization.version,
      desc: authorization.desc,
      expiresAt: authorization.expiresAt
    };
  }

  private localKeyStatus(appid: string): { configured: boolean; fingerprint: string | null } {
    const file = this.keyFile(appid);
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) return { configured: false, fingerprint: null };
      const content = fs.readFileSync(file);
      if (!looksLikePrivateKey(content)) return { configured: false, fingerprint: null };
      return {
        configured: true,
        fingerprint: crypto.createHash('sha256').update(content).digest('hex').slice(0, 12)
      };
    } catch {
      return { configured: false, fingerprint: null };
    }
  }

  private requireKey(appid: string): string {
    const file = this.keyFile(appid);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch {
      throw new Error(`没有找到 ${appid} 的上传私钥；请在管理端配置`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`${appid} 的私钥不能是符号链接`);
    if (!looksLikePrivateKey(fs.readFileSync(file))) throw new Error(`${appid} 的私钥格式不正确`);
    return file;
  }

  private keyFile(appid: string): string {
    return path.join(this.keyDir, `${appid}.key`);
  }

  private workDir(): string {
    return fs.mkdtempSync(path.join(this.packageRoot, 'pkg-'));
  }

  private archiveLimits() {
    const number = (name: string, fallback: number) => {
      const value = Number(this.env[name] || 0);
      return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
    };
    return {
      ...DEFAULT_ARCHIVE_LIMITS,
      maxCompressedBytes: number('WXA_WECHAT_MAX_PACKAGE_BYTES', DEFAULT_ARCHIVE_LIMITS.maxCompressedBytes),
      maxUncompressedBytes: number('WXA_WECHAT_MAX_UNCOMPRESSED_BYTES', DEFAULT_ARCHIVE_LIMITS.maxUncompressedBytes),
      maxFiles: number('WXA_WECHAT_MAX_FILES', DEFAULT_ARCHIVE_LIMITS.maxFiles),
      maxFileBytes: number('WXA_WECHAT_MAX_FILE_BYTES', DEFAULT_ARCHIVE_LIMITS.maxFileBytes)
    };
  }

  /** 错误信息不泄露私钥路径、远程 Token 或管理 Token。 */
  private publicError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return redactText(
      message,
      [String(this.env.WXA_WECHAT_CI_REMOTE_TOKEN || ''), String(this.env.WXA_CONSOLE_TOKEN || '')],
      [this.keyDir]
    );
  }

  private setProgress(projectId: string, action: string, message: string, percent: number, taskId?: string, status?: string): void {
    this.progress.set(projectId, { action, message, percent, at: now(), taskId, status });
  }

  private audit(entry: {
    action: string;
    appid: string;
    projectId: string;
    taskId?: string;
    ip?: string;
    actor?: string | null;
    ok: boolean;
    message: string;
  }): void {
    const record = {
      time: now(),
      ip: entry.ip || null,
      actor: sanitizeActor(entry.actor),
      action: entry.action,
      appid: entry.appid,
      projectId: entry.projectId,
      taskId: entry.taskId || null,
      ok: entry.ok,
      message: this.publicError(entry.message)
    };
    try {
      const file = path.join(this.auditDir, `audit-${new Date().toISOString().slice(0, 10)}.jsonl`);
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {
      // 审计失败不应改变业务结果；真实操作前的门禁仍在
    }
  }

  private record(item: Omit<WechatHistoryItem, 'id' | 'at'>): WechatHistoryItem {
    const history = this.readHistory();
    const record: WechatHistoryItem = { ...item, id: crypto.randomBytes(6).toString('hex'), at: item.updatedAt || now() };
    history.unshift(record);
    this.writeHistory(history.slice(0, 200));
    return record;
  }

  private upsertRemoteRecord(projectId: string, task: CiTask): WechatHistoryItem {
    const history = this.readHistory();
    const existing = history.find(item => item.taskId === task.id);
    const record: WechatHistoryItem = {
      id: task.id,
      appid: task.appid,
      projectId,
      action: task.action,
      mode: 'remote',
      status: task.status,
      taskId: task.id,
      ok: task.status === 'success',
      version: task.version,
      desc: task.desc,
      at: existing?.at || task.createdAt || now(),
      updatedAt: task.updatedAt || now(),
      size: task.result?.size || task.package?.bytes,
      error: task.error?.message,
      qrcode: Boolean(task.result?.qrcode) || Boolean(existing?.qrcode),
      percent: task.progress.percent,
      message: task.progress.message,
      source: 'remote'
    };
    if (existing) Object.assign(existing, record);
    else history.unshift(record);
    this.writeHistory(history.slice(0, 200));
    return record;
  }

  private updateRecord(appid: string, taskId: string, patch: Partial<WechatHistoryItem>): WechatHistoryItem {
    const history = this.readHistory();
    const index = history.findIndex(item => item.taskId === taskId && item.appid === appid);
    if (index < 0) throw new Error(`历史记录不存在：${taskId}`);
    history[index] = { ...history[index], ...patch };
    this.writeHistory(history);
    return history[index];
  }

  private findRecord(appid: string, taskId: string): WechatHistoryItem | undefined {
    return this.readHistory().find(item => item.appid === appid && item.taskId === taskId);
  }

  private toCiTask(record: WechatHistoryItem): CiTask {
    const status = record.status || (record.ok ? 'success' : 'failed');
    const at = record.at;
    const updatedAt = record.updatedAt || at;
    return {
      id: record.taskId || record.id,
      appid: record.appid,
      action: record.action,
      status,
      version: record.version,
      desc: record.desc,
      createdAt: at,
      updatedAt,
      startedAt: status === 'running' ? at : undefined,
      finishedAt: isTerminalStatus(status) ? updatedAt : undefined,
      progress: {
        percent: record.percent ?? (status === 'success' ? 100 : 0),
        message: record.message || record.error || status,
        at: updatedAt
      },
      error: record.error ? { code: 'E_REMOTE_TASK', message: record.error } : null,
      result: status === 'success'
        ? {
            qrcode: Boolean(record.qrcode),
            size: record.size,
            message: record.action === 'preview' ? '预览二维码已生成' : '已上传为微信开发版本'
          }
        : null,
      package: null,
      runnerVersion: 'nas'
    };
  }

  private readHistory(): WechatHistoryItem[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'));
      return Array.isArray(parsed) ? parsed as WechatHistoryItem[] : [];
    } catch {
      return [];
    }
  }

  private writeHistory(history: WechatHistoryItem[]): void {
    fs.writeFileSync(this.historyFile, JSON.stringify(history.slice(0, 200), null, 2), { mode: 0o600 });
  }
}

function looksLikePrivateKey(content: Buffer): boolean {
  if (content.length < 64 || content.length > 64 * 1024) return false;
  const text = content.toString('utf8');
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) && /-----END [A-Z ]*PRIVATE KEY-----/.test(text);
}
