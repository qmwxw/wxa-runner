import fs from 'fs';
import http from 'http';
import https from 'https';
import { URL } from 'url';
import {
  CI_API_PREFIX,
  CI_OPERATOR_HEADER,
  CI_SHA256_HEADER,
  type CiAction,
  type CiAllowlistResponse,
  type CiAllowlistSnapshot,
  type CiAllowlistUpdateResponse,
  type CiHealthResponse,
  type CiKeyDeleteResponse,
  type CiKeyInstallResponse,
  type CiKeyStatus,
  type CiRunnerStatus,
  type CiTask
} from './protocol';

export interface RemoteCiClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
}

export interface RemoteSubmitInput {
  appid: string;
  action: CiAction;
  version?: string;
  desc?: string;
  packagePath: string;
  sha256: string;
  bytes: number;
  files?: number;
  actor?: string;
  force?: boolean;
}

export class RemoteCiError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly details?: unknown;

  constructor(code: string, message: string, status?: number, details?: unknown) {
    super(message);
    this.name = 'RemoteCiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/** NAS 调腾讯云执行器的客户端；只走 Tailscale，不实现任何微信协议。 */
export class RemoteCiClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(options: RemoteCiClientOptions) {
    if (!options.baseUrl) throw new RemoteCiError('E_CI_CONFIG', '缺少 WXA_WECHAT_CI_REMOTE_URL', 500);
    if (!options.token) throw new RemoteCiError('E_CI_CONFIG', '缺少 WXA_WECHAT_CI_REMOTE_TOKEN', 500);
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.timeoutMs = options.timeoutMs || 120_000;
    const parsed = new URL(this.baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new RemoteCiError('E_CI_CONFIG', '远程执行器地址必须是 http(s)', 500);
    }
  }

  async health(): Promise<CiHealthResponse> {
    return this.requestJson<CiHealthResponse>('GET', '/health', { auth: false, timeoutMs: 8000 });
  }

  async status(appid?: string): Promise<CiRunnerStatus> {
    const query = appid ? `?appid=${encodeURIComponent(appid)}` : '';
    return this.requestJson<CiRunnerStatus>('GET', `${CI_API_PREFIX}/status${query}`, { timeoutMs: 10_000 });
  }

  async getAllowlist(): Promise<CiAllowlistSnapshot> {
    const response = await this.requestJson<CiAllowlistResponse>('GET', `${CI_API_PREFIX}/allowlist`, { timeoutMs: 10_000 });
    return response.allowlist;
  }

  async addAllowlist(appid: string, actor?: string): Promise<CiAllowlistUpdateResponse> {
    return this.requestJson<CiAllowlistUpdateResponse>(
      'PUT',
      `${CI_API_PREFIX}/allowlist/${encodeURIComponent(appid)}`,
      { headers: actor ? { [CI_OPERATOR_HEADER]: actor } : {}, timeoutMs: 10_000 }
    );
  }

  async removeAllowlist(appid: string, actor?: string): Promise<CiAllowlistUpdateResponse> {
    return this.requestJson<CiAllowlistUpdateResponse>(
      'DELETE',
      `${CI_API_PREFIX}/allowlist/${encodeURIComponent(appid)}`,
      { headers: actor ? { [CI_OPERATOR_HEADER]: actor } : {}, timeoutMs: 10_000 }
    );
  }

  async getKey(appid: string): Promise<CiKeyStatus> {
    const response = await this.requestJson<{ ok: true; key: CiKeyStatus }>(
      'GET',
      `${CI_API_PREFIX}/keys/${encodeURIComponent(appid)}`,
      { timeoutMs: 10_000 }
    );
    return response.key;
  }

  async deleteKey(appid: string, actor?: string): Promise<CiKeyDeleteResponse> {
    return this.requestJson<CiKeyDeleteResponse>(
      'DELETE',
      `${CI_API_PREFIX}/keys/${encodeURIComponent(appid)}`,
      { headers: actor ? { [CI_OPERATOR_HEADER]: actor } : {}, timeoutMs: 10_000 }
    );
  }

  /** 管理员同步私钥；请求体只发送一次，不写日志。返回状态只含哈希。 */
  async installKey(
    appid: string,
    content: Buffer,
    actor?: string,
    options: { replaceExisting?: boolean } = {}
  ): Promise<CiKeyStatus> {
    const headers: Record<string, string> = { 'content-type': 'application/x-pem-file' };
    if (actor) headers[CI_OPERATOR_HEADER] = actor;
    if (options.replaceExisting !== false) headers['x-wxa-replace-key'] = '1';
    const response = await this.requestJson<CiKeyInstallResponse>(
      'POST',
      `${CI_API_PREFIX}/keys/${encodeURIComponent(appid)}`,
      { headers, body: content, timeoutMs: 30_000 }
    );
    return response.key;
  }

  async getTask(id: string): Promise<CiTask> {
    const response = await this.requestJson<{ task: CiTask }>('GET', `${CI_API_PREFIX}/tasks/${encodeURIComponent(id)}`);
    return response.task;
  }

  async submitTask(input: RemoteSubmitInput): Promise<{ task: CiTask; deduplicated: boolean }> {
    const params = new URLSearchParams({ appid: input.appid, action: input.action });
    if (input.version) params.set('version', input.version);
    if (input.desc) params.set('desc', input.desc);
    if (input.force) params.set('force', '1');
    const headers: Record<string, string> = {
      'content-type': 'application/gzip',
      'content-length': String(input.bytes),
      [CI_SHA256_HEADER]: input.sha256
    };
    if (input.files) headers['x-package-files'] = String(input.files);
    if (input.actor) headers[CI_OPERATOR_HEADER] = input.actor;
    const response = await this.requestJson<{ task: CiTask; deduplicated?: boolean }>(
      'POST',
      `${CI_API_PREFIX}/tasks?${params.toString()}`,
      { headers, streamFile: input.packagePath, timeoutMs: Math.max(this.timeoutMs, 300_000) }
    );
    return { task: response.task, deduplicated: Boolean(response.deduplicated) };
  }

  async qrcode(id: string): Promise<Buffer> {
    return this.requestBinary(`${CI_API_PREFIX}/tasks/${encodeURIComponent(id)}/qrcode`);
  }

  /** 提交并轮询到终态；超出总等待时间时抛出 E_CI_TIMEOUT，但远程任务仍会继续。 */
  async submitAndWait(
    input: RemoteSubmitInput,
    options: { pollIntervalMs?: number; timeoutMs?: number; onProgress?: (task: CiTask) => void } = {}
  ): Promise<{ task: CiTask; deduplicated: boolean }> {
    const submitted = await this.submitTask(input);
    const interval = options.pollIntervalMs || 1000;
    const deadline = Date.now() + (options.timeoutMs || 15 * 60_000);
    let task = submitted.task;
    options.onProgress?.(task);
    while (task.status === 'pending' || task.status === 'running') {
      if (Date.now() >= deadline) {
        throw new RemoteCiError('E_CI_TIMEOUT', `等待远程任务 ${task.id} 超时；任务可能仍在执行`, 504, { taskId: task.id, task });
      }
      await new Promise(resolve => setTimeout(resolve, interval));
      task = await this.getTask(task.id);
      options.onProgress?.(task);
    }
    return { task, deduplicated: submitted.deduplicated };
  }

  private requestJson<T>(
    method: string,
    pathname: string,
    options: { headers?: Record<string, string>; streamFile?: string; body?: Buffer; auth?: boolean; timeoutMs?: number } = {}
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const url = new URL(`${this.baseUrl}${pathname}`);
      const transport = url.protocol === 'https:' ? https : http;
      const headers: http.OutgoingHttpHeaders = {
        accept: 'application/json',
        ...options.headers
      };
      if (options.auth !== false) headers.authorization = `Bearer ${this.token}`;
      let stream: fs.ReadStream | undefined;
      if (options.streamFile) {
        stream = fs.createReadStream(options.streamFile);
        stream.on('error', error => reject(new RemoteCiError('E_CI_PACKAGE_READ', `读取上传包失败：${error.message}`, 500)));
      } else if (options.body) {
        headers['content-length'] = String(options.body.length);
      } else if (method === 'POST' && !headers['content-type']) {
        headers['content-type'] = 'application/json';
        headers['content-length'] = '0';
      }
      const request = transport.request(
        url,
        { method, headers, timeout: options.timeoutMs || this.timeoutMs },
        response => {
          const chunks: Buffer[] = [];
          response.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let data: any = null;
            try {
              data = text ? JSON.parse(text) : null;
            } catch {
              data = { text };
            }
            if (!response.statusCode || response.statusCode >= 400) {
              reject(toRemoteError(response.statusCode || 500, data));
              return;
            }
            resolve(data as T);
          });
        }
      );
      request.on('timeout', () => request.destroy(new RemoteCiError('E_CI_TIMEOUT', '连接远程执行器超时', 504)));
      request.on('error', error => {
        if (error instanceof RemoteCiError) reject(error);
        else reject(new RemoteCiError('E_CI_UNREACHABLE', `无法连接远程执行器（${this.baseUrl}）：${error.message}`, 503));
      });
      if (stream) stream.pipe(request);
      else if (options.body) request.end(options.body);
      else request.end();
    });
  }

  private requestBinary(pathname: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const url = new URL(`${this.baseUrl}${pathname}`);
      const transport = url.protocol === 'https:' ? https : http;
      const request = transport.request(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.token}`, accept: 'image/png' },
        timeout: this.timeoutMs
      }, response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        response.on('end', () => {
          const buffer = Buffer.concat(chunks);
          if (!response.statusCode || response.statusCode >= 400) {
            let data: any = null;
            try {
              data = JSON.parse(buffer.toString('utf8'));
            } catch {
              data = null;
            }
            reject(toRemoteError(response.statusCode || 500, data));
            return;
          }
          resolve(buffer);
        });
      });
      request.on('timeout', () => request.destroy(new RemoteCiError('E_CI_TIMEOUT', '下载二维码超时', 504)));
      request.on('error', error => {
        if (error instanceof RemoteCiError) reject(error);
        else reject(new RemoteCiError('E_CI_UNREACHABLE', `无法连接远程执行器：${error.message}`, 503));
      });
      request.end();
    });
  }
}

function toRemoteError(status: number, data: any): RemoteCiError {
  const code = data?.error?.code || `E_HTTP_${status}`;
  const message = data?.error?.message || data?.error || data?.message || `远程执行器返回 HTTP ${status}`;
  return new RemoteCiError(String(code), String(message), status, data);
}
