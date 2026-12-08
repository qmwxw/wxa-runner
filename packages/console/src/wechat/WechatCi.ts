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
  secureEquals,
  type CiKeyStatus,
  type CiQueueStatus,
  type CiDiskStatus,
  type CiTask
} from '@open-wxa/wxa-ci-runner';
import type { ProjectManager } from '../projects/ProjectManager';
import { now } from '../shared/types';

export interface WechatPreviewOptions {
  desc?: string;
  version?: string;
  /** true 且 WXA_WECHAT_CI_ENABLE=1 时才走真实微信 CI；默认 dry-run */
  real?: boolean;
  confirm?: boolean;
  confirmToken?: string;
  actor?: string | null;
  ip?: string;
}

export interface WechatUploadOptions {
  version: string;
  desc: string;
  real?: boolean;
  confirm?: boolean;
  confirmToken?: string;
  actor?: string | null;
  ip?: string;
}

export interface WechatHistoryItem {
  id: string;
  appid: string;
  projectId: string;
  action: 'preview' | 'upload';
  mode: 'dry-run' | 'real' | 'remote';
  status?: string;
  taskId?: string;
  ok: boolean;
  version?: string;
  desc?: string;
  at: string;
  size?: number;
  error?: string;
  qrcode?: boolean;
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
  confirmRequired: boolean;
  confirmConfigured: boolean;
  appidAllowed: boolean;
  keyConfigured: boolean;
  keyFingerprint: string | null;
  projectValid: boolean;
  projectError?: string;
  remote?: WechatRemoteStatus;
}

export interface WechatCiOptions {
  env?: NodeJS.ProcessEnv;
  remoteClient?: RemoteCiClient;
}

interface RealRequestContext {
  action: 'preview' | 'upload';
  confirm?: boolean;
  confirmToken?: string;
  actor?: string | null;
  ip?: string;
}

/**
 * 微信官方 CI 封装：只使用官方 miniprogram-ci，不自行实现上传协议。
 *
 * - local：腾讯执行器就是当前 NAS 进程，沿用原来的本地 miniprogram-ci。
 * - remote：NAS 只负责打包和发起任务，私钥与真实调用都在腾讯云 `wechat-ci-runner`。
 * - dry-run：默认模式，只生成流程演示二维码，不访问微信服务器。
 *
 * 私钥路径/内容不会进入日志、审计、前端响应或 MCP 结果；只返回指纹。
 */
export class WechatCi {
  private readonly env: NodeJS.ProcessEnv;
  private readonly keyDir: string;
  private readonly historyFile: string;
  private readonly auditDir: string;
  private readonly packageRoot: string;
  private readonly injectedRemote?: RemoteCiClient;
  private readonly progress = new Map<string, { action: string; message: string; percent: number; at: string; taskId?: string; status?: string }>();

  constructor(
    private readonly manager: ProjectManager,
    private readonly dataDir: string,
    options: WechatCiOptions = {}
  ) {
    this.env = options.env || process.env;
    this.injectedRemote = options.remoteClient;
    this.keyDir = path.resolve(this.env.WXA_WECHAT_KEY_DIR || path.join(dataDir, 'wechat', 'keys'));
    this.historyFile = path.join(dataDir, 'wechat', 'history.json');
    this.auditDir = path.join(dataDir, 'wechat', 'audit');
    this.packageRoot = path.join(dataDir, 'wechat', 'packages');
    for (const dir of [this.keyDir, path.dirname(this.historyFile), this.auditDir, this.packageRoot]) {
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

  private isAppidAllowed(appid: string): boolean {
    if (!isValidAppId(appid)) return false;
    return this.allowedAppids().includes(appid.toLowerCase());
  }

  private confirmConfigured(): boolean {
    return String(this.env.WXA_WECHAT_CI_CONFIRM_TOKEN || '').length >= 16;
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
      confirmRequired: true,
      confirmConfigured: this.confirmConfigured(),
      appidAllowed: this.isAppidAllowed(appid),
      keyConfigured,
      keyFingerprint,
      projectValid,
      projectError,
      ...(remote ? { remote } : {})
    };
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
        message: 'dry-run：未调用微信服务器；确认凭据和版本后传 real:true、confirm:true 和确认口令',
        history: record
      };
    }

    this.assertRealAllowed(project.appid, { action: 'preview', ...options });
    const desc = options.desc ? sanitizeDesc(options.desc) : undefined;
    const version = options.version ? sanitizeVersion(options.version) : undefined;
    const actor = sanitizeActor(options.actor);
    if (this.activeMode() === 'remote') {
      return this.remoteSubmit(project, {
        action: 'preview',
        version,
        desc,
        actor,
        ip: options.ip
      });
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
        message: 'dry-run：未上传。真实上传需要 WXA_WECHAT_CI_ENABLE=1、AppID 白名单、确认口令、私钥和 confirm:true；不会自动提交审核或发布',
        history: record
      };
    }

    this.assertRealAllowed(project.appid, { action: 'upload', ...options });
    const actor = sanitizeActor(options.actor);
    if (this.activeMode() === 'remote') {
      return this.remoteSubmit(project, { action: 'upload', version, desc, actor, ip: options.ip });
    }
    return this.localUpload(project, { version, desc, actor, ip: options.ip });
  }

  async history(projectId: string): Promise<WechatHistoryItem[]> {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    const local = this.readHistory().filter(item => item.appid === project.appid);
    if (this.configuredMode() !== 'remote') return local.slice(0, 50);
    try {
      const tasks = await this.remote().listTasks({ appid: project.appid, limit: 50 });
      const remote = tasks.map(task => this.toHistoryItem(projectId, task));
      return [...remote, ...local]
        .sort((a, b) => String(b.at).localeCompare(String(a.at)))
        .slice(0, 50);
    } catch {
      return local.slice(0, 50);
    }
  }

  async progress_(projectId: string): Promise<Record<string, unknown> | null> {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    if (this.configuredMode() === 'remote') {
      try {
        const tasks = await this.remote().listTasks({ appid: project.appid, limit: 20 });
        const active = tasks.find(task => !isTerminalStatus(task.status)) || tasks[0];
        if (active) {
          return {
            action: active.action,
            message: active.progress.message,
            percent: active.progress.percent,
            at: active.progress.at,
            taskId: active.id,
            status: active.status,
            error: active.error?.message || null
          };
        }
      } catch {
        // 远程不可达时退回本地进度，页面仍可显示连接错误
      }
    }
    return this.progress.get(projectId) || null;
  }

  async tasks(projectId: string, limit = 50): Promise<CiTask[]> {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    if (this.configuredMode() !== 'remote') return [];
    return this.remote().listTasks({ appid: project.appid, limit });
  }

  async task(projectId: string, taskId: string): Promise<CiTask> {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    if (this.configuredMode() !== 'remote') throw new Error('当前不是远程 CI 模式，没有远程任务');
    const task = await this.remote().getTask(taskId);
    if (task.appid.toLowerCase() !== project.appid.toLowerCase()) {
      throw new Error(`任务 ${taskId} 不属于当前项目 AppID`);
    }
    return task;
  }

  async taskQrcode(projectId: string, taskId: string): Promise<Buffer> {
    await this.task(projectId, taskId);
    return this.remote().qrcode(taskId);
  }

  async cancelTask(projectId: string, taskId: string, context: { actor?: string | null; ip?: string } = {}): Promise<Record<string, unknown>> {
    const task = await this.task(projectId, taskId);
    const result = await this.remote().cancelTask(taskId);
    this.audit({
      action: `cancel:${task.action}`,
      appid: task.appid,
      projectId,
      taskId,
      ip: context.ip,
      actor: sanitizeActor(context.actor),
      ok: true,
      message: result.message
    });
    return result as unknown as Record<string, unknown>;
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
      const client = this.remote();
      const submitted = await client.submitTask({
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
      this.setProgress(project.id, options.action, submitted.deduplicated ? '远程已有相同任务' : '远程任务已进入队列', 12, submitted.task.id, submitted.task.status);
      this.audit({
        action: options.action,
        appid: project.appid,
        projectId: project.id,
        taskId: submitted.task.id,
        ip: options.ip,
        actor: options.actor,
        ok: true,
        message: submitted.deduplicated ? '命中远程幂等/重复防护' : '已提交远程执行器'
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
        message: options.action === 'preview'
          ? '已提交远程执行器生成预览二维码；二维码生成后通过任务二维码接口获取，不会访问未授权的微信内部接口'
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

  private toHistoryItem(projectId: string, task: CiTask): WechatHistoryItem {
    return {
      id: task.id,
      taskId: task.id,
      appid: task.appid,
      projectId,
      action: task.action,
      mode: 'remote',
      status: task.status,
      ok: task.status === 'success',
      version: task.version,
      desc: task.desc,
      at: task.finishedAt || task.startedAt || task.createdAt,
      size: task.result?.size || task.package?.bytes,
      error: task.error?.message,
      qrcode: Boolean(task.result?.qrcode),
      source: 'remote'
    };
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

  /**
   * 真实操作的四层门禁：总开关 + 管理端认证 + AppID 白名单 + 独立确认口令。
   * 只有 confirmToken 被单独配置且以常量时间比较通过才执行，任意请求传 confirm:true 远远不够。
   */
  private assertRealAllowed(appid: string, context: RealRequestContext): void {
    if (!this.enabled()) {
      throw new Error('真实微信 CI 未启用：设置 WXA_WECHAT_CI_ENABLE=1 后再调用，并确认私钥和 AppID 白名单');
    }
    if (!this.env.WXA_CONSOLE_TOKEN) {
      throw new Error('管理 API 未启用认证（WXA_CONSOLE_TOKEN 为空），拒绝执行真实上传/预览');
    }
    const allowed = this.allowedAppids();
    if (!allowed.length) {
      throw new Error('未配置 WXA_WECHAT_CI_ALLOWED_APPIDS；真实操作必须显式限制 AppID');
    }
    if (!allowed.includes(appid.toLowerCase())) {
      throw new Error(`AppID 不在真实操作白名单：${appid}`);
    }
    const expected = String(this.env.WXA_WECHAT_CI_CONFIRM_TOKEN || '');
    if (expected.length < 16) {
      throw new Error('未配置安全的 WXA_WECHAT_CI_CONFIRM_TOKEN（至少 16 个字符），拒绝真实操作');
    }
    if (context.confirm !== true) throw new Error('真实操作需要显式 confirm:true');
    if (!context.confirmToken || !secureEquals(expected, context.confirmToken)) {
      throw new Error('真实操作确认口令不正确');
    }
    if (this.configuredMode() === 'remote') {
      if (!String(this.env.WXA_WECHAT_CI_REMOTE_URL || '').trim()) throw new Error('远程 CI 未配置 WXA_WECHAT_CI_REMOTE_URL');
      if (!String(this.env.WXA_WECHAT_CI_REMOTE_TOKEN || '').trim()) throw new Error('远程 CI 未配置 WXA_WECHAT_CI_REMOTE_TOKEN');
    }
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

  /** 错误信息不泄露私钥路径、远程 Token、确认口令或管理 Token。 */
  private publicError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return redactText(
      message,
      [
        String(this.env.WXA_WECHAT_CI_CONFIRM_TOKEN || ''),
        String(this.env.WXA_WECHAT_CI_REMOTE_TOKEN || ''),
        String(this.env.WXA_CONSOLE_TOKEN || '')
      ],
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
    const record: WechatHistoryItem = { ...item, id: crypto.randomBytes(6).toString('hex'), at: now() };
    history.unshift(record);
    fs.writeFileSync(this.historyFile, JSON.stringify(history.slice(0, 200), null, 2), { mode: 0o600 });
    return record;
  }

  private readHistory(): WechatHistoryItem[] {
    try {
      return JSON.parse(fs.readFileSync(this.historyFile, 'utf8')) as WechatHistoryItem[];
    } catch {
      return [];
    }
  }
}

function looksLikePrivateKey(content: Buffer): boolean {
  if (content.length < 64 || content.length > 64 * 1024) return false;
  const text = content.toString('utf8');
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) && /-----END [A-Z ]*PRIVATE KEY-----/.test(text);
}
