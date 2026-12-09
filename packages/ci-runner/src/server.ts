import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import http, { IncomingMessage, ServerResponse } from 'http';
import path from 'path';
import type { AddressInfo } from 'net';
import type { CiRunnerConfig } from './config';
import { CiError, asCiError, badRequest, notFound, unauthorized } from './errors';
import { KEY_MAX_BYTES } from './keys';
import type { Logger } from './logger';
import {
  CI_API_PREFIX,
  CI_OPERATOR_HEADER,
  CI_SERVICE_NAME,
  CI_SHA256_HEADER,
  type CiAction,
  type CiAllowlistResponse,
  type CiAllowlistUpdateResponse,
  type CiHealthResponse,
  type CiKeyDeleteResponse,
  type CiKeyInstallResponse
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
  const generalLimiter = new RateLimiter(config.rateLimitPerMinute);
  const taskLimiter = new RateLimiter(config.taskRateLimitPerMinute);
  const keyLimiter = new RateLimiter(10, 60_000);
  const allowlistLimiter = new RateLimiter(60, 60_000);
  const startedAt = Date.now();
  const sockets = new Set<import('net').Socket>();

  const server = http.createServer((req, res) => {
    void handle(req, res).catch(error => {
      const ciError = asCiError(error);
      if (ciError.status >= 500) {
        logger.error('请求处理失败', { method: req.method, path: req.url, code: ciError.code, message: ciError.message });
      }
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

    if (!route.startsWith(CI_API_PREFIX)) throw notFound('接口不存在', 'E_ROUTE_NOT_FOUND');
    const supplied = bearerToken(req);
    if (!supplied || !tokenEquals(config.token, supplied)) {
      logger.warn('执行器认证失败', { ip, method, route });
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
      sendJson(res, 200, await service.status(url.searchParams.get('appid') || undefined));
      return;
    }
    if (route === `${CI_API_PREFIX}/allowlist` && method === 'GET') {
      const allowlist = service.allowlist();
      if (!allowlist) throw new CiError('E_ALLOWLIST_UNAVAILABLE', '执行器白名单存储未启用', 503);
      const payload: CiAllowlistResponse = { ok: true, allowlist };
      sendJson(res, 200, payload);
      return;
    }
    const allowlistMatch = /^\/api\/v1\/allowlist\/(wx[0-9a-f]{16})$/i.exec(route);
    if (allowlistMatch) {
      if (method !== 'PUT' && method !== 'DELETE') throw notFound('接口不存在', 'E_ROUTE_NOT_FOUND');
      const limitedAllowlist = allowlistLimiter.check(ip);
      if (!limitedAllowlist.allowed) {
        res.setHeader('retry-after', String(limitedAllowlist.retryAfterSeconds));
        throw new CiError('E_RATE_LIMITED', '白名单操作过于频繁，请稍后再试', 429);
      }
      const appid = allowlistMatch[1].toLowerCase();
      const actor = sanitizeActor(req.headers[CI_OPERATOR_HEADER]);
      try {
        const result = method === 'PUT'
          ? service.addAllowlist(appid, actor)
          : service.removeAllowlist(appid, actor);
        logger.info(method === 'PUT' ? '远程白名单新增' : '远程白名单移除', {
          ip,
          actor,
          appid,
          changed: result.changed,
          revision: result.allowlist.revision
        });
        const payload: CiAllowlistUpdateResponse = { ok: true, appid, ...result };
        sendJson(res, 200, payload);
      } catch (error) {
        const ciError = asCiError(error);
        logger.warn('远程白名单操作失败', { ip, actor, appid, method, code: ciError.code, message: ciError.message });
        throw ciError;
      }
      return;
    }
    const keyMatch = /^\/api\/v1\/keys\/(wx[0-9a-f]{16})$/i.exec(route);
    if (keyMatch) {
      const appid = keyMatch[1].toLowerCase();
      if (method === 'GET') {
        sendJson(res, 200, { ok: true, key: service.keyStatus(appid) });
        return;
      }
      if (method === 'DELETE') {
        const limited = keyLimiter.check(ip);
        if (!limited.allowed) {
          res.setHeader('retry-after', String(limited.retryAfterSeconds));
          throw new CiError('E_RATE_LIMITED', '私钥操作过于频繁，请稍后再试', 429);
        }
        const actor = sanitizeActor(req.headers[CI_OPERATOR_HEADER]);
        const removed = service.removeKey(appid);
        logger.info('远程私钥删除', { ip, actor, appid, keyRemoved: removed.removed });
        const payload: CiKeyDeleteResponse = {
          ok: true,
          appid,
          keyRemoved: removed.removed,
          keySha256: removed.sha256
        };
        sendJson(res, 200, payload);
        return;
      }
      if (method !== 'POST') throw notFound('接口不存在', 'E_ROUTE_NOT_FOUND');
      await handleKeyInstall(req, res, appid, ip);
      return;
    }
    if (route === `${CI_API_PREFIX}/tasks` && method === 'POST') {
      await handleSubmit(req, res, url, ip);
      return;
    }

    const match = /^\/api\/v1\/tasks\/([0-9a-f]{16,32})(\/qrcode)?$/i.exec(route);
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
      if (!service.get(id)) throw notFound(`任务不存在：${id}`, 'E_TASK_NOT_FOUND');
      const file = service.qrcodePath(id);
      if (!file) throw notFound('该任务没有可用的预览二维码', 'E_QRCODE_NOT_FOUND');
      const buffer = await fsp.readFile(file);
      res.setHeader('content-type', 'image/png');
      res.setHeader('content-length', String(buffer.length));
      res.statusCode = 200;
      res.end(buffer);
      return;
    }
    throw notFound('接口不存在', 'E_ROUTE_NOT_FOUND');
  }

  async function handleKeyInstall(req: IncomingMessage, res: ServerResponse, appid: string, ip: string): Promise<void> {
    const limited = keyLimiter.check(ip);
    if (!limited.allowed) {
      res.setHeader('retry-after', String(limited.retryAfterSeconds));
      throw new CiError('E_RATE_LIMITED', '私钥安装过于频繁，请稍后再试', 429);
    }
    const actor = sanitizeActor(req.headers[CI_OPERATOR_HEADER]);
    const contentLength = Number(req.headers['content-length'] || 0);
    if (contentLength && contentLength > KEY_MAX_BYTES) {
      throw new CiError('E_KEY_TOO_LARGE', `私钥超过上限：${KEY_MAX_BYTES} 字节`, 413);
    }
    let content: Buffer;
    try {
      content = await receiveBody(req, KEY_MAX_BYTES);
    } catch (error) {
      if (error instanceof CiError && error.status === 413) res.setHeader('connection', 'close');
      throw error;
    }
    if (!content.length) throw badRequest('私钥内容为空');
    const replaceExisting = String(req.headers['x-wxa-replace-key'] || '') === '1';
    try {
      const key = service.installKey(appid, content, { replaceExisting });
      logger.info('远程私钥安装成功', { ip, actor, appid, keyFingerprint: key.keyFingerprint, replaceExisting });
      const payload: CiKeyInstallResponse = { ok: true, key };
      sendJson(res, 200, payload);
    } catch (error) {
      const ciError = asCiError(error);
      logger.warn('远程私钥安装失败', { ip, actor, appid, code: ciError.code, message: ciError.message });
      throw ciError;
    }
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
    const actor = sanitizeActor(req.headers[CI_OPERATOR_HEADER]);
    const declaredSha = String(req.headers[CI_SHA256_HEADER] || '').toLowerCase();
    if (declaredSha && !/^[0-9a-f]{64}$/.test(declaredSha)) throw badRequest('x-content-sha256 格式不正确');
    const declaredFiles = clampInt(String(req.headers['x-package-files'] || ''), 0, 0, 10_000_000);

    const contentLength = Number(req.headers['content-length'] || 0);
    if (contentLength && contentLength > config.maxPackageBytes) {
      throw new CiError('E_PACKAGE_TOO_LARGE', `上传包超过上限：${contentLength} 字节`, 413);
    }

    const dir = path.join(config.tmpDir, '.incoming');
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
        actor,
        force
      });
      logger.info('远程任务提交', {
        ip,
        actor,
        appid,
        action,
        taskId: result.task.id,
        deduplicated: result.deduplicated
      });
      if (result.deduplicated) await fsp.rm(temporary, { force: true });
      sendJson(res, result.deduplicated ? 200 : 202, {
        task: result.task,
        ...(result.deduplicated ? { deduplicated: true } : {})
      }, { 'x-ci-task-id': result.task.id, ...(result.deduplicated ? { 'x-ci-deduplicated': 'true' } : {}) });
    } catch (error) {
      const ciError = asCiError(error);
      logger.warn('远程任务提交失败', { ip, actor, appid, action, code: ciError.code, message: ciError.message });
      throw ciError;
    } finally {
      // 去重命中时 service 不会接管临时包，这里统一清理
      await fsp.rm(temporary, { force: true });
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

/** 读取小请求体（私钥）；超过上限立即拒绝，不写盘。 */
function receiveBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let done = false;
    const fail = (error: Error): void => {
      if (done) return;
      done = true;
      req.resume();
      reject(error);
    };
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        fail(new CiError('E_KEY_TOO_LARGE', `私钥超过上限：${maxBytes} 字节`, 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('aborted', () => fail(new CiError('E_CLIENT_ABORTED', '请求连接中断', 400)));
    req.on('error', error => fail(new CiError('E_UPLOAD_FAILED', `读取请求失败：${error.message}`, 400)));
  });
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
