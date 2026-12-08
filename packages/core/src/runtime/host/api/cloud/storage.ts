import type { CloudFileSeed } from '../../../../setup';
import { CloudError } from './database';

interface StoredFile {
  fileID: string;
  cloudPath: string;
  bytes: Uint8Array;
  contentType: string;
  tempUrl?: string;
}

type CallbackOptions<T> = {
  success?: (result: T) => void;
  fail?: (error: CloudError) => void;
  complete?: (result: T | CloudError) => void;
};

/** 云存储的本地实现：文件内容保存在内存里，getTempFileURL / downloadFile 返回 Blob URL */
export class CloudFileStore {
  private readonly files = new Map<string, StoredFile>();

  constructor(private readonly env: string) {}

  seed(files: Record<string, CloudFileSeed> = {}): void {
    for (const [cloudPath, seed] of Object.entries(files)) {
      const { bytes, contentType } = decodeSeed(seed, cloudPath);
      const fileID = this.fileID(cloudPath);
      this.files.set(fileID, { fileID, cloudPath: normalizePath(cloudPath), bytes, contentType });
    }
  }

  upload(options: { cloudPath: string; filePath: string } & CallbackOptions<any>): Promise<any> {
    return finish(this.uploadInternal(options), options, 'cloud.uploadFile');
  }

  download(options: { fileID: string } & CallbackOptions<any>): Promise<any> {
    return finish(this.downloadInternal(options?.fileID), options, 'cloud.downloadFile');
  }

  getTempFileURL(options: { fileList: string[] } & CallbackOptions<any>): Promise<any> {
    return finish(this.getTempFileURLInternal(options?.fileList || []), options, 'cloud.getTempFileURL');
  }

  deleteFile(options: { fileList: string[] } & CallbackOptions<any>): Promise<any> {
    return finish(this.deleteInternal(options?.fileList || []), options, 'cloud.deleteFile');
  }

  private async uploadInternal(options: { cloudPath?: string; filePath?: string }): Promise<any> {
    const cloudPath = options?.cloudPath;
    const filePath = options?.filePath;
    if (!cloudPath || typeof cloudPath !== 'string') throw new CloudError('uploadFile 需要 cloudPath');
    if (!filePath || typeof filePath !== 'string') throw new CloudError('uploadFile 需要 filePath');
    const bytes = await readBytes(filePath);
    const fileID = this.fileID(cloudPath);
    this.revoke(fileID);
    this.files.set(fileID, {
      fileID,
      cloudPath: normalizePath(cloudPath),
      bytes,
      contentType: contentTypeOf(cloudPath)
    });
    return { fileID, statusCode: 200, errMsg: 'cloud.uploadFile:ok' };
  }

  private async downloadInternal(fileID: string): Promise<any> {
    const file = this.files.get(fileID);
    if (!file) throw new CloudError(`文件不存在：${fileID}`, 404);
    const tempFilePath = this.tempUrl(file);
    return { tempFilePath, statusCode: 200, errMsg: 'cloud.downloadFile:ok' };
  }

  private async getTempFileURLInternal(fileList: string[]): Promise<any> {
    return {
      fileList: fileList.map(fileID => {
        const file = this.files.get(fileID);
        if (!file) return { fileID, tempFileURL: '', status: -1, errMsg: 'file not found' };
        return { fileID, tempFileURL: this.tempUrl(file), status: 0, errMsg: 'ok' };
      }),
      errMsg: 'cloud.getTempFileURL:ok'
    };
  }

  private async deleteInternal(fileList: string[]): Promise<any> {
    return {
      fileList: fileList.map(fileID => {
        const existed = this.files.has(fileID);
        this.revoke(fileID);
        this.files.delete(fileID);
        return { fileID, status: existed ? 0 : -1, errMsg: existed ? 'ok' : 'file not found' };
      }),
      errMsg: 'cloud.deleteFile:ok'
    };
  }

  private fileID(cloudPath: string): string {
    return `cloud://${this.env}/${normalizePath(cloudPath)}`;
  }

  private tempUrl(file: StoredFile): string {
    if (file.tempUrl) return file.tempUrl;
    file.tempUrl = createObjectUrl(file.bytes, file.contentType);
    return file.tempUrl;
  }

  private revoke(fileID: string): void {
    const file = this.files.get(fileID);
    if (file?.tempUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(file.tempUrl);
    }
  }
}

async function readBytes(filePath: string): Promise<Uint8Array> {
  if (typeof fetch !== 'function') throw new CloudError('当前环境不支持读取本地文件');
  try {
    const response = await fetch(filePath);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    throw new CloudError(`读取文件失败 ${filePath}：${(error as Error).message}`);
  }
}

function createObjectUrl(bytes: Uint8Array, contentType: string): string {
  if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    return URL.createObjectURL(new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], { type: contentType }));
  }
  // 没有 Blob URL 的测试环境退回 data URL
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:${contentType};base64,${btoa(binary)}`;
}

function decodeSeed(seed: CloudFileSeed, cloudPath: string): { bytes: Uint8Array; contentType: string } {
  if (typeof seed === 'string') {
    return { bytes: new TextEncoder().encode(seed), contentType: contentTypeOf(cloudPath) };
  }
  if ('base64' in seed) {
    const binary = atob(seed.base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return { bytes, contentType: seed.contentType || contentTypeOf(cloudPath) };
  }
  return { bytes: new TextEncoder().encode(seed.text), contentType: seed.contentType || contentTypeOf(cloudPath) };
}

function normalizePath(cloudPath: string): string {
  return String(cloudPath).replace(/^\/+/, '');
}

function contentTypeOf(cloudPath: string): string {
  const ext = cloudPath.split('.').pop()?.toLowerCase();
  const types: Record<string, string> = {
    txt: 'text/plain; charset=utf-8',
    json: 'application/json; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    css: 'text/css; charset=utf-8',
    html: 'text/html; charset=utf-8',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    webp: 'image/webp',
    mp3: 'audio/mpeg',
    mp4: 'video/mp4',
    pdf: 'application/pdf'
  };
  return (ext && types[ext]) || 'application/octet-stream';
}

function finish<T>(promise: Promise<T>, options: CallbackOptions<T> | undefined, api: string): Promise<T> {
  const result = promise.catch(error => {
    throw error instanceof CloudError ? error : new CloudError(`${api}:fail ${(error as Error).message}`);
  });
  if (options?.success || options?.fail || options?.complete) {
    result.catch(() => undefined);
    result.then(
      value => {
        options.success?.(value);
        options.complete?.(value);
      },
      error => {
        options.fail?.(error);
        options.complete?.(error);
      }
    );
  }
  return result;
}