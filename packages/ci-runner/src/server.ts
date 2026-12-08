import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import http, { IncomingMessage, ServerResponse } from 'http';
import path from 'path';
import type { AddressInfo } from 'net';
import { AuditLog } from './audit';
import type { CiRunnerConfig } from './config';
import { CiError, asCiError, badRequest, notFound, unauthorized } from './errors';
import type { Logger } from './logger';
import {
  CI_API_PREFIX,
  CI_IDEMPOTENCY_HEADER,
  CI_OPERATOR_HEADER,
  CI_SERVICE_NAME,
  CI_SHA256_HEADER,
  type CiAction,
  type CiHealthResponse
} from './protocol';
import { RateLimiter, sanitizeActor } from './security';
import type { CiService } from './service';

export interface CiServerOptions {
  config: CiRunnerConfig;
  service: CiService;
  logger: Logger;
}

export interface CiServer {
  server: http.Server;
  listen(port?: number, host?: string): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

export function createCiServer(options: CiServerOptions): CiServer {
  const { config, service, logger } = options;
  const audit = new AuditLog(path.join(config.logsDir), logger);
  const generalLimiter = new RateLimiter(config.rateLimitPerMinute);
  const taskLimiter = new RateLimiter(config.taskRateLimitPerMinute);
  const startedAt = Date.now();
  const sockets = new Set<import('net').Socket>();

  const server = http.createServer((req, res) => {
    void handle(req, res).catch(error => {
      const ciError = asCiError(error);
      if (ciError.status >= 500) logger.error('请求处理失败', { method: req.method, path: req.url, code: ciError.code, message: ciError.message });
      sendError(res, ciError);
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.requestTimeout = 15 * 60_000;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 15_000;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    setBaseHeaders(res);
    const method = req.method || 'GET';
    const url = new URL(req.url || '/', 'http://localhost');
    const ip = clientIp(req);
    const route = url.pathname;

    if (route === '/health') {
      const health: CiHealthResponse = {
        ok: true,
        service: CI_SERVICE_NAME,
        version: config.version,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000)
      };
      sendJson(res, 200, health);
      return;
    }

    // 所有业务接口都必须认证；/health 只做容器存活检查，不暴露密钥/队列细节。
    if (!route.startsWith(CI_API_PREFIX)) throw notFound('接口不存在', 'E_ROUTE_NOT_FOUND');
    const supplied = bearerToken(req);
    if (!supplied || !tokenEquals(config.token, supplied)) {
      audit.write({ ip, method, route, status: 401, ok: false, message: '认证失败' });
      res.setHeader('www-authenticate', 'Bearer');
      throw unauthorized();
    }

    const general = generalLimiter.check(ip);
    if (!general.allowed) {
      res.setHeader('retry-after', String(general.retryAfterSeconds));
      throw new CiError('E_RATE_LIMITED', '请求过于频繁，请稍后再试', 429);
    }

    if (route === `${CI_API_PREFIX}/health` && method === 'GET') {
      sendJson(res, 200, await service.status());
      return;
    }
    if (route === `${CI_API_PREFIX}/status` && method === 'GET') {
      const appid = url.searchParams.get('appid') || undefined;
      sendJson(res, 200, await service.status(appid));
      return;
    }
    if (route === `${CI_API_PREFIX}/tasks` && method === 'GET') {
      const limit = clampInt(url.searchParams.get('limit'), 50, 1, 500);
      const tasks = service.list({
        appid: url.searchParams.get('appid') || undefined,
        action: url.searchParams.get('action') || undefined,
        status: url.searchParams.get('status') || undefined,
        limit
      });
      sendJson(res, 200, { tasks, total: tasks.length });
      return;
    }
    if (route === `${CI_API_PREFIX}/tasks` && method === 'POST') {
      await handleSubmit(req, res, url, ip);
      return;
    }

    const match = /^\/api\/v1\/tasks\/([0-9a-f]{16,32})(\/cancel|\/qrcode)?$/i.exec(route);
    if (!match) throw notFound('接口不存在', 'E_ROUTE_NOT_FOUND');
    const id = match[1].toLowerCase();
    const suffix = match[2];
    if (!suffix && method === 'GET') {
      const task = service.get(id);
      if (!task) throw notFound(`任务不存在：${id}`, 'E_TASK_NOT_FOUND');
      sendJson(res, 200, { task });
      return;
    }
    if (suffix === '/qrcode' && method === 'GET') {
      const task = service.get(id);
      if (!task) throw notFound(`任务不存在：${id}`, 'E_TASK_NOT_FOUND');
      const file = service.qrcodePath(id);
      if (!file) throw notFound('该任务没有可用的预览二维码', 'E_QRCODE_NOT_FOUND');
      const buffer = await fsp.readFile(file);
      res.setHeader('content-type', 'image/png');
      res.setHeader('content-length', String(buffer.length));
      res.statusCode = 200;
      res.end(buffer);
      return;
    }
    if (suffix === '/cancel' && method === 'POST') {
      const result = service.cancel(id);
      audit.write({
        ip,
        actor: req.headers[CI_OPERATOR_HEADER] as string | undefined,
        method,
        route,
        taskId: id,
        appid: result.task.appid,
        action: result.task.action,
        status: 200,
        ok: true,
        message: result.message
      });
      sendJson(res, 200, result);
      return;
    }
    throw notFound('接口不存在', 'E_ROUTE_NOT_FOUND');
  }

  async function handleSubmit(req: IncomingMessage, res: ServerResponse, url: URL, ip: string): Promise<void> {
    const limited = taskLimiter.check(ip);
    if (!limited.allowed) {
      res.setHeader('retry-after', String(limited.retryAfterSeconds));
      throw new CiError('E_RATE_LIMITED', '上传任务过于频繁，请稍后再试', 429);
    }
    const appid = String(url.searchParams.get('appid') || '').trim();
    const action = String(url.searchParams.get('action') || '').trim() as CiAction;
    if (!appid) throw badRequest('需要 appid');
    if (action !== 'preview' && action !== 'upload') throw badRequest('action 必须是 preview 或 upload');
    const version = url.searchParams.get('version') || undefined;
    const desc = url.searchParams.get('desc') || undefined;
    const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
    const idempotencyKey = sanitizeIdempotencyKey(req.headers[CI_IDEMPOTENCY_HEADER]);
    const actor = sanitizeActor(req.headers[CI_OPERATOR_HEADER]);
    const declaredSha = String(req.headers[CI_SHA256_HEADER] || '').toLowerCase();
    if (declaredSha && !/^[0-9a-f]{64}$/.test(declaredSha)) throw badRequest('x-content-sha256 格式不正确');
    const declaredFiles = clampInt(String(req.headers['x-package-files'] || ''), 0, 0, 10_000_000);

    const contentLength = Number(req.headers['content-length'] || 0);
    if (contentLength && contentLength > config.maxPackageBytes) {
      throw new CiError('E_PACKAGE_TOO_LARGE', `上传包超过上限：${contentLength} 字节`, 413);
    }

    const dir = path.join(config.jobsDir, '.incoming');
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const temporary = path.join(dir, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tgz`);
    let received: { bytes: number; sha256: string };
    try {
      received = await receivePackage(req, temporary, config.maxPackageBytes);
    } catch (error) {
      await fsp.rm(temporary, { force: true });
      if (error instanceof CiError && error.status === 413) res.setHeader('connection', 'close');
      throw error;
    }
    if (!received.bytes) {
      await fsp.rm(temporary, { force: true });
      throw badRequest('上传包为空');
    }
    if (declaredSha && declaredSha !== received.sha256) {
      await fsp.rm(temporary, { force: true });
      throw new CiError('E_PACKAGE_HASH_MISMATCH', '上传包 SHA-256 与声明不一致', 400);
    }

    try {
      const result = await service.submit({
        appid,
        action,
        version,
        desc,
        packagePath: temporary,
        sha256: received.sha256,
        bytes: received.bytes,
        files: declaredFiles || undefined,
        idempotencyKey,
        actor,
        force
      });
      audit.write({
        ip,
        actor,
        method: 'POST',
        route: url.pathname,
        action,
        appid,
        taskId: result.task.id,
        status: 202,
        ok: true,
        message: result.deduplicated ? '命中幂等/重复防护，返回已有任务' : '任务已进入队列'
      });
      sendJson(res, result.deduplicated ? 200 : 202, {
        task: result.task,
        ...(result.deduplicated ? { deduplicated: true } : {})
      }, { 'x-ci-task-id': result.task.id, ...(result.deduplicated ? { 'x-ci-deduplicated': 'true' } : {}) });
    } catch (error) {
      await fsp.rm(temporary, { force: true });
      const ciError = asCiError(error);
      audit.write({ ip, actor, method: 'POST', route: url.pathname, action, appid, status: ciError.status, ok: false, message: ciError.message });
      throw ciError;
    }
  }

  function listen(port = config.port, host = config.host): Promise<{ host: string; port: number }> {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const address = server.address() as AddressInfo;
        resolve({ host: address.address, port: address.port });
      });
    });
  }

  function close(): Promise<void> {
    return new Promise(resolve => {
      server.close(() => resolve());
      for (const socket of sockets) socket.end();
    });
  }

  return { server, listen, close };
}

function tokenEquals(expected: string, supplied: string): boolean {
  const left = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const right = crypto.createHash('sha256').update(supplied, 'utf8').digest();
  return crypto.timingSafeEqual(left, right);
}

function bearerToken(req: IncomingMessage): string {
  const header = String(req.headers.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function clientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress || 'unknown';
}

function sanitizeIdempotencyKey(value: unknown): string | null {
  const text = Array.isArray(value) ? value[0] : value;
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  // oxlint-disable-next-line no-control-regex -- 拒绝请求头里的控制字符
  if (trimmed.length > 128 || /[\u0000-\u001f]/.test(trimmed)) throw badRequest('Idempotency-Key 不合法');
  return trimmed;
}

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function setBaseHeaders(res: ServerResponse): void {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('referrer-policy', 'no-referrer');
}

function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', String(body.length));
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  res.end(body);
}

function sendError(res: ServerResponse, error: CiError): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  sendJson(res, error.status, { error: { code: error.code, message: error.message } });
}

/** 流式接收上传包，边写盘边计大小和 SHA-256；超过限制立即停止写盘。 */
function receivePackage(req: IncomingMessage, file: string, maxBytes: number): Promise<{ bytes: number; sha256: string }> {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file, { flags: 'wx', mode: 0o600 });
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    let done = false;

    const fail = (error: Error): void => {
      if (done) return;
      done = true;
      req.unpipe?.(out);
      out.destroy();
      fs.rm(file, { force: true }, () => undefined);
      reject(error);
    };

    req.on('data', (chunk: Buffer) => {
      if (done) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        fail(new CiError('E_PACKAGE_TOO_LARGE', `上传包超过上限：${maxBytes} 字节`, 413));
        return;
      }
      hash.update(chunk);
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => req.resume());
      }
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      out.end(() => resolve({ bytes, sha256: hash.digest('hex') }));
    });
    req.on('aborted', () => fail(new CiError('E_CLIENT_ABORTED', '上传连接中断', 400)));
    req.on('error', error => fail(new CiError('E_UPLOAD_FAILED', `上传失败：${error.message}`, 400)));
    out.on('error', error => fail(new CiError('E_UPLOAD_FAILED', `写入上传包失败：${error.message}`, 500)));
  });
}
