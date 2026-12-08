import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import * as ci from 'miniprogram-ci';
import QRCode from 'qrcode';
import type { ProjectManager } from '../projects/ProjectManager';
import { now } from '../shared/types';

export interface WechatPreviewOptions {
  desc?: string;
  version?: string;
  /** true 且 WXA_WECHAT_CI_ENABLE=1 时才走真实 miniprogram-ci；默认 dry-run */
  real?: boolean;
  confirm?: boolean;
}

export interface WechatUploadOptions {
  version: string;
  desc: string;
  real?: boolean;
  confirm?: boolean;
}

export interface WechatHistoryItem {
  id: string;
  appid: string;
  projectId: string;
  action: 'preview' | 'upload';
  mode: 'dry-run' | 'real';
  ok: boolean;
  version?: string;
  desc?: string;
  at: string;
  size?: number;
  error?: string;
}

export interface WechatStatus {
  projectId: string;
  appid: string;
  keyConfigured: boolean;
  keyFingerprint: string | null;
  uploadEnabled: boolean;
  projectValid: boolean;
  projectError?: string;
}

/**
 * 微信官方 CI 封装：只使用 miniprogram-ci，不自行实现上传协议。
 * 私钥从数据目录读取，绝不写入日志、报告、前端响应或 MCP 结果；默认 dry-run。
 */
export class WechatCi {
  private readonly keyDir: string;
  private readonly historyFile: string;
  private readonly progress = new Map<string, { action: string; message: string; percent: number; at: string }>();

  constructor(
    private readonly manager: ProjectManager,
    private readonly dataDir: string
  ) {
    this.keyDir = path.resolve(process.env.WXA_WECHAT_KEY_DIR || path.join(dataDir, 'wechat', 'keys'));
    this.historyFile = path.join(dataDir, 'wechat', 'history.json');
    fs.mkdirSync(this.keyDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.historyFile), { recursive: true });
  }

  status(projectId: string): WechatStatus {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    const appid = project.appid;
    const keyFile = this.keyFile(appid);
    let keyFingerprint: string | null = null;
    if (fs.existsSync(keyFile)) {
      keyFingerprint = crypto.createHash('sha256').update(fs.readFileSync(keyFile)).digest('hex').slice(0, 12);
    }
    let projectValid = false;
    let projectError: string | undefined;
    try {
      this.validateProject(projectId);
      projectValid = true;
    } catch (error) {
      projectError = (error as Error).message;
    }
    return {
      projectId,
      appid,
      keyConfigured: !!keyFingerprint,
      keyFingerprint,
      uploadEnabled: process.env.WXA_WECHAT_CI_ENABLE === '1',
      projectValid,
      projectError
    };
  }

  async preview(projectId: string, options: WechatPreviewOptions = {}): Promise<Record<string, unknown>> {
    const project = this.validateProject(projectId);
    const real = options.real === true;
    if (!real) {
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
        appid: project.appid,
        qrcodeDataUrl: dataUrl,
        message: 'dry-run：未调用微信服务器；确认凭据和版本后传 real:true 且 confirm:true',
        history: record
      };
    }
    this.assertRealAllowed(options.confirm);
    const keyFile = this.requireKey(project.appid);
    const outDir = path.join(this.dataDir, 'wechat', 'qrcodes');
    fs.mkdirSync(outDir, { recursive: true });
    const qrcodePath = path.join(outDir, `${project.appid}-${Date.now()}.png`);
    const instance = this.projectInstance(project.path, project.appid, keyFile);
    this.setProgress(projectId, 'preview', '开始生成微信预览二维码', 0);
    try {
      await ci.preview({
        project: instance,
        desc: options.desc || 'wxa-runner preview',
        version: options.version || 'preview',
        setting: { es6: true, minify: true, autoPrefixWXSS: true },
        qrcodeFormat: 'image',
        qrcodeOutputDest: qrcodePath,
        onProgressUpdate: (event: any) => this.setProgress(projectId, 'preview', String(event?.message || event?._msg || '生成中'), Number(event?._msg?.percent) || 0)
      });
      const dataUrl = `data:image/png;base64,${fs.readFileSync(qrcodePath).toString('base64')}`;
      this.setProgress(projectId, 'preview', '二维码已生成', 100);
      const record = this.record({ projectId, appid: project.appid, action: 'preview', mode: 'real', ok: true, desc: options.desc });
      return { ok: true, dryRun: false, appid: project.appid, qrcodeDataUrl: dataUrl, history: record };
    } catch (error) {
      this.setProgress(projectId, 'preview', '生成失败', 0);
      const message = this.redact((error as Error).message);
      this.record({ projectId, appid: project.appid, action: 'preview', mode: 'real', ok: false, desc: options.desc, error: message });
      throw new Error(`微信预览二维码生成失败：${message}`);
    }
  }

  async upload(projectId: string, options: WechatUploadOptions): Promise<Record<string, unknown>> {
    const project = this.validateProject(projectId);
    if (!options.version || typeof options.version !== 'string') throw new Error('需要 version');
    if (!options.desc || typeof options.desc !== 'string') throw new Error('需要 desc');
    if (!options.real) {
      const record = this.record({
        projectId, appid: project.appid, action: 'upload', mode: 'dry-run', ok: true,
        version: options.version, desc: options.desc
      });
      return {
        ok: true,
        dryRun: true,
        uploaded: false,
        appid: project.appid,
        version: options.version,
        desc: options.desc,
        message: 'dry-run：未上传。真实上传需要 WXA_WECHAT_CI_ENABLE=1、私钥和 confirm:true；不会自动提交审核或发布',
        history: record
      };
    }
    this.assertRealAllowed(options.confirm);
    const keyFile = this.requireKey(project.appid);
    const instance = this.projectInstance(project.path, project.appid, keyFile);
    this.setProgress(projectId, 'upload', '开始上传', 0);
    try {
      const result = await ci.upload({
        project: instance,
        version: options.version,
        desc: options.desc,
        setting: { es6: true, minify: true, autoPrefixWXSS: true },
        onProgressUpdate: (event: any) => this.setProgress(projectId, 'upload', String(event?.message || event?._msg || '上传中'), Number(event?._msg?.percent) || 0)
      });
      const size = Number((result as any)?.size) || undefined;
      this.setProgress(projectId, 'upload', '上传完成（开发版本）', 100);
      const record = this.record({
        projectId, appid: project.appid, action: 'upload', mode: 'real', ok: true,
        version: options.version, desc: options.desc, size
      });
      return {
        ok: true,
        dryRun: false,
        uploaded: true,
        published: false,
        appid: project.appid,
        version: options.version,
        desc: options.desc,
        size,
        message: '已上传为微信开发版本，不等于正式发布；未提交审核、未设置体验版',
        history: record
      };
    } catch (error) {
      this.setProgress(projectId, 'upload', '上传失败', 0);
      this.record({
        projectId, appid: project.appid, action: 'upload', mode: 'real', ok: false,
        version: options.version, desc: options.desc, error: this.redact((error as Error).message)
      });
      throw new Error(`微信上传失败：${this.redact((error as Error).message)}`);
    }
  }

  history(projectId: string): WechatHistoryItem[] {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    return this.readHistory().filter(item => item.appid === project.appid).slice(0, 50);
  }

  progress_(projectId: string): { action: string; message: string; percent: number; at: string } | null {
    return this.progress.get(projectId) || null;
  }

  private validateProject(projectId: string) {
    const project = this.manager.get(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    if (!/^wx[0-9a-f]{16}$/i.test(project.appid)) throw new Error(`appid 不合法：${project.appid || '空'}`);
    if (!fs.existsSync(path.join(project.path, 'project.config.json'))) throw new Error('缺少 project.config.json');
    if (!fs.existsSync(path.join(project.projectPath, 'app.json'))) throw new Error('缺少 app.json');
    const config = JSON.parse(fs.readFileSync(path.join(project.path, 'project.config.json'), 'utf8'));
    if (config.appid && config.appid !== project.appid) throw new Error(`appid 不一致：配置 ${config.appid}，项目 ${project.appid}`);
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

  private assertRealAllowed(confirm: boolean | undefined): void {
    if (process.env.WXA_WECHAT_CI_ENABLE !== '1') {
      throw new Error('真实微信 CI 未启用：设置 WXA_WECHAT_CI_ENABLE=1 后再调用，并确认私钥和 AppID 白名单');
    }
    if (confirm !== true) throw new Error('真实操作需要显式 confirm:true；不会自动提交审核或发布');
  }

  private requireKey(appid: string): string {
    const file = this.keyFile(appid);
    if (!fs.existsSync(file)) throw new Error(`没有找到 ${appid} 的上传私钥；请由管理员放到 ${path.join(this.keyDir, '<appid>.key')}`);
    return file;
  }

  private keyFile(appid: string): string {
    return path.join(this.keyDir, `${appid}.key`);
  }

  /** 错误信息里不泄露私钥路径，更不泄露私钥内容 */
  private redact(message: string): string {
    return String(message).split(this.keyDir).join('<wechat-key-dir>');
  }

  private setProgress(projectId: string, action: string, message: string, percent: number): void {
    this.progress.set(projectId, { action, message, percent, at: now() });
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