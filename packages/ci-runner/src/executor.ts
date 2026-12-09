import fs from 'fs';
import path from 'path';
import * as ci from 'miniprogram-ci';
import { CiError } from './errors';
import type { CiTask, CiTaskResult, CiSubPackageInfo, CiPluginInfo } from './protocol';

export interface CiExecutionRequest {
  task: CiTask;
  /** 解包后的项目根目录（含 project.config.json） */
  projectPath: string;
  privateKeyPath: string;
  qrcodePath: string;
  /** 可写的任务目录；miniprogram-ci 会按 cwd 创建编译缓存 */
  workDir: string;
  onProgress: (percent: number, message: string) => void;
}

export interface CiExecutor {
  preview(request: CiExecutionRequest): Promise<CiTaskResult>;
  upload(request: CiExecutionRequest): Promise<CiTaskResult>;
}

/** 官方 miniprogram-ci 适配器；生产环境只用这里执行真实微信上传/预览。 */
export class MiniprogramCiExecutor implements CiExecutor {
  private project(request: CiExecutionRequest): ci.Project {
    return new ci.Project({
      appid: request.task.appid,
      type: 'miniProgram',
      projectPath: request.projectPath,
      privateKeyPath: request.privateKeyPath,
      ignores: ['node_modules/**/*', '.git/**/*', 'test-results/**/*', '**/*.key']
    });
  }

  async preview(request: CiExecutionRequest): Promise<CiTaskResult> {
    fs.mkdirSync(path.dirname(request.qrcodePath), { recursive: true, mode: 0o700 });
    fs.rmSync(request.qrcodePath, { force: true });
    const result = await withWritableCwd(request.workDir, () => ci.preview({
      project: this.project(request),
      desc: request.task.desc || 'wxa-runner preview',
      version: request.task.version || 'preview',
      setting: { es6: true, minify: true, autoPrefixWXSS: true },
      qrcodeFormat: 'image',
      qrcodeOutputDest: request.qrcodePath,
      onProgressUpdate: event => report(request, event)
    }));
    if (!fs.existsSync(request.qrcodePath)) {
      throw new CiError('E_QRCODE_MISSING', 'miniprogram-ci 没有生成预览二维码图片', 502);
    }
    const stat = fs.statSync(request.qrcodePath);
    if (stat.size < 64 || stat.size > 8 * 1024 * 1024) {
      throw new CiError('E_QRCODE_INVALID', '预览二维码图片大小异常', 502);
    }
    return {
      qrcode: true,
      subPackageInfo: normalizeSubPackages(result?.subPackageInfo),
      pluginInfo: normalizePlugins(result?.pluginInfo),
      message: '预览二维码已生成；扫码后是微信临时预览，不是体验版，也不代表发布'
    };
  }

  async upload(request: CiExecutionRequest): Promise<CiTaskResult> {
    const result = await withWritableCwd(request.workDir, () => ci.upload({
      project: this.project(request),
      version: request.task.version || '',
      desc: request.task.desc || '',
      setting: { es6: true, minify: true, autoPrefixWXSS: true },
      onProgressUpdate: event => report(request, event)
    }));
    const subPackageInfo = normalizeSubPackages(result?.subPackageInfo);
    const size = subPackageInfo?.reduce((sum, item) => sum + item.size, 0) || Number((result as unknown as { size?: number })?.size) || undefined;
    return {
      qrcode: false,
      size,
      subPackageInfo,
      pluginInfo: normalizePlugins(result?.pluginInfo),
      message: '已上传为微信开发版本，不等于体验版或正式发布；未提交审核'
    };
  }
}

function report(request: CiExecutionRequest, event: unknown): void {
  const { percent, message } = parseProgress(event);
  request.onProgress(percent, message);
}

/**
 * miniprogram-ci 的 Summer 编译器把缓存目录建在 cwd 下（md5 目录名），
 * 容器根文件系统只读时会 EROFS。调用期间切到任务目录，结束后恢复。
 * 执行器队列并发为 1，chdir 不会与其它任务交错。
 */
async function withWritableCwd<T>(dir: string, task: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return await task();
  } finally {
    process.chdir(previous);
  }
}

export function parseProgress(event: unknown): { percent: number; message: string } {
  if (typeof event === 'string') return { percent: 0, message: event.slice(0, 300) };
  if (!event || typeof event !== 'object') return { percent: 0, message: '执行中' };
  const record = event as Record<string, any>;
  const inner = record._msg && typeof record._msg === 'object' ? record._msg : record;
  const rawPercent = inner.percent ?? record.percent ?? inner.progress ?? record.progress;
  const percent = Number.isFinite(Number(rawPercent)) ? Number(rawPercent) : 0;
  const message = String(inner.message ?? inner.msg ?? record.message ?? record.msg ?? '执行中').slice(0, 300);
  return { percent: Math.max(0, Math.min(100, percent)), message };
}

function normalizeSubPackages(value: unknown): CiSubPackageInfo[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter(item => item && typeof item === 'object')
    .map(item => {
      const record = item as Record<string, unknown>;
      return { name: String(record.name ?? ''), size: Number(record.size) || 0 };
    });
}

function normalizePlugins(value: unknown): CiPluginInfo[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter(item => item && typeof item === 'object')
    .map(item => {
      const record = item as Record<string, unknown>;
      return {
        pluginProviderAppid: String(record.pluginProviderAppid ?? ''),
        version: String(record.version ?? ''),
        size: Number(record.size) || 0
      };
    });
}
