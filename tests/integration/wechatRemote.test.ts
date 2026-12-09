import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CiService,
  KeyStore,
  Logger,
  createCiServer,
  ensureDirectories,
  loadConfig,
  type CiExecutionRequest,
  type CiExecutor,
  type CiTaskResult
} from '@open-wxa/wxa-ci-runner';
import { ProjectManager } from '../../packages/console/src/projects/ProjectManager';
import { BrowserHub } from '../../packages/console/src/browser/BrowserHub';
import { WechatCi } from '../../packages/console/src/wechat/WechatCi';
import { createApp } from '../../packages/console/src/server/app';
import { createProject, png } from '../helpers';

const APPID = 'wx1234567890abcdef';
const RUNNER_TOKEN = 'runner-token-1234567890';
const CONSOLE_TOKEN = 'console-token-1234567890';
const FAKE_KEY = `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(96)}\n-----END PRIVATE KEY-----\n`;
const REAL_KEY = String(crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
const QR_PNG = png(32, 32);

const temps: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterAll(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

class HangingExecutor implements CiExecutor {
  preview(): Promise<CiTaskResult> {
    return new Promise(() => undefined);
  }
  upload(): Promise<CiTaskResult> {
    return new Promise(() => undefined);
  }
}

class RecordingExecutor implements CiExecutor {  readonly extracted: string[][] = [];
  preview(request: CiExecutionRequest): Promise<CiTaskResult> {
    this.extracted.push(walk(request.projectPath, request.projectPath));
    fs.writeFileSync(request.qrcodePath, QR_PNG);
    request.onProgress(60, 'remote preview');
    return Promise.resolve({ qrcode: true, message: 'remote preview ok' });
  }
  upload(request: CiExecutionRequest): Promise<CiTaskResult> {
    this.extracted.push(walk(request.projectPath, request.projectPath));
    request.onProgress(80, 'remote upload');
    return Promise.resolve({ qrcode: false, size: 456, message: 'remote upload ok' });
  }
}

function walk(root: string, dir: string): string[] {
  const result: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    const relative = path.relative(root, absolute).replace(/\\/g, '/');
    if (entry.isDirectory()) result.push(...walk(root, absolute));
    else result.push(relative);
  }
  return result;
}

async function startRunner(executor: CiExecutor, options: { installKey?: boolean } = {}): Promise<{ baseUrl: string; dataDir: string }> {
  const dataDir = temp('nas-ci-data-');
  const config = loadConfig({
    CI_RUNNER_TOKEN: RUNNER_TOKEN,
    CI_ALLOW_REAL: '1',
    CI_ALLOWED_APPIDS: APPID,
    CI_TMP_DIR: path.join(dataDir, 'tmp'),
    CI_KEYS_DIR: path.join(dataDir, 'keys'),
    CI_MIN_FREE_DISK_BYTES: '0',
    CI_RATE_LIMIT_PER_MINUTE: '1000',
    CI_TASK_RATE_LIMIT_PER_MINUTE: '1000',
    CI_TASK_TIMEOUT_MS: '10000'
  });
  ensureDirectories(config);
  if (options.installKey !== false) {
    fs.writeFileSync(path.join(config.keysDir, `${APPID}.key`), FAKE_KEY, { mode: 0o600 });
  }
  const logger = new Logger({ secrets: () => [config.token], keyDirs: [config.keysDir], echo: false });
  const service = new CiService({
    config,
    keys: new KeyStore(config.keysDir, config.allowedAppids, logger),
    executor,
    logger,
    limits: {
      maxCompressedBytes: config.maxPackageBytes,
      maxUncompressedBytes: config.maxUncompressedBytes,
      maxFiles: config.maxFiles,
      maxFileBytes: config.maxFileBytes
    }
  });
  const server = createCiServer({ config, service, logger });
  const address = await server.listen(0, '127.0.0.1');
  service.start();
  closers.push(async () => {
    await service.stop();
    await server.close();
  });
  return { baseUrl: `http://127.0.0.1:${address.port}`, dataDir };
}

function setupProject(): { manager: ProjectManager; projectId: string; dataDir: string; projectRoot: string } {
  const workspace = temp('nas-ws-');
  const dataDir = temp('nas-console-data-');
  const project = createProject({
    'project.config.json': { appid: APPID, projectname: '远程 CI 测试', miniprogramRoot: 'miniprogram/' },
    'miniprogram/app.json': { pages: ['pages/index/index'] },
    'miniprogram/app.js': 'App({});',
    'miniprogram/pages/index/index.js': 'Page({});',
    'miniprogram/miniprogram_npm/demo/index.js': 'module.exports = 1;',
    'miniprogram/private.wx1234567890abcdef.key': FAKE_KEY,
    '.key/private.wx1234567890abcdef.key': REAL_KEY,
    'miniprogram/.env': 'TOKEN=secret',
    'miniprogram/wxa.setup.js': 'module.exports = {};'
  });
  fs.cpSync(project, path.join(workspace, 'demo'), { recursive: true });
  const manager = new ProjectManager({
    workspaceRoots: [workspace],
    dataDir,
    baseLibCacheDir: path.join(dataDir, 'baselib'),
    workerPath: path.join(dataDir, 'project-worker.js'),
    browser: new BrowserHub(),
    portRange: { start: 47400, end: 47500 },
    adminPort: 47400
  });
  const added = manager.add(path.join(workspace, 'demo'));
  return { manager, projectId: added.id, dataDir, projectRoot: added.path };
}

function env(baseUrl: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    WXA_WECHAT_CI_MODE: 'remote',
    WXA_WECHAT_CI_ENABLE: '1',
    WXA_WECHAT_CI_REMOTE_URL: baseUrl,
    WXA_WECHAT_CI_REMOTE_TOKEN: RUNNER_TOKEN,
    WXA_WECHAT_CI_ALLOWED_APPIDS: APPID,
    WXA_CONSOLE_TOKEN: CONSOLE_TOKEN,
    ...overrides
  };
}

async function waitTask(wechat: WechatCi, projectId: string, taskId: string, timeoutMs = 10_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = await wechat.task(projectId, taskId);
    if (['success', 'failed', 'interrupted'].includes(task.status)) return task;
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  throw new Error(`远程任务 ${taskId} 等待超时`);
}

describe('NAS → 腾讯云 ci-runner 远程集成', () => {
  it('状态、预览、二维码、上传、历史和密钥隔离', async () => {
    const executor = new RecordingExecutor();
    const { baseUrl } = await startRunner(executor);
    const { manager, projectId, dataDir, projectRoot } = setupProject();
    try {
      const wechat = new WechatCi(manager, dataDir, { env: env(baseUrl) });
      const status = await wechat.status(projectId);
      expect(status.mode).toBe('remote');
      expect(status.configuredMode).toBe('remote');
      expect(status.uploadEnabled).toBe(true);
      expect(status.appidAllowed).toBe(true);
      expect(status.authorizationRequired).toBe(true);
      expect(status.keyConfigured).toBe(true);
      expect(status.keyFingerprint).toMatch(/^[0-9a-f]{12}$/);
      expect(status.remote?.reachable).toBe(true);
      expect(status.remote?.version).toBeTruthy();

      const dry = await wechat.upload(projectId, { version: '1.0.0', desc: 'dry-run' });
      expect(dry.dryRun).toBe(true);

      const previewAuth = wechat.createAuthorization(projectId, { action: 'preview', desc: '远程预览' });
      const preview = await wechat.preview(projectId, {
        desc: '远程预览', real: true, confirm: true, authorizationId: previewAuth.id, actor: 'tester'
      });
      expect(preview.mode).toBe('remote');
      expect(preview.dryRun).toBe(false);
      expect(preview.taskId).toBeTruthy();
      await expect(wechat.preview(projectId, {
        desc: '远程预览', real: true, confirm: true, authorizationId: previewAuth.id
      })).rejects.toThrow(/无效|过期/);
      const previewTask = await waitTask(wechat, projectId, String(preview.taskId));
      expect(previewTask.status).toBe('success');
      const qr = await wechat.taskQrcode(projectId, previewTask.id);
      expect(qr.subarray(1, 4).toString()).toBe('PNG');

      const uploadAuth = wechat.createAuthorization(projectId, { action: 'upload', version: '1.0.0-test', desc: '远程开发版本' });
      const upload = await wechat.upload(projectId, {
        version: '1.0.0-test', desc: '远程开发版本', real: true, confirm: true, authorizationId: uploadAuth.id, actor: 'tester'
      });
      expect(upload.mode).toBe('remote');
      const uploadTask = await waitTask(wechat, projectId, String(upload.taskId));
      expect(uploadTask.status).toBe('success');
      expect(uploadTask.action).toBe('upload');
      expect(uploadTask.result?.size).toBe(456);

      const history = await wechat.history(projectId);
      expect(history.filter(item => item.mode === 'remote').length).toBeGreaterThanOrEqual(2);
      expect(history.some(item => item.status === 'success' && item.action === 'preview')).toBe(true);
      expect(history.some(item => item.status === 'success' && item.action === 'upload')).toBe(true);

      const allExtracted = executor.extracted.flat();
      expect(allExtracted).toContain('project.config.json');
      expect(allExtracted).toContain('miniprogram/miniprogram_npm/demo/index.js');
      expect(allExtracted.some(file => file.endsWith('.key'))).toBe(false);
      expect(allExtracted).not.toContain('miniprogram/.env');
      expect(allExtracted).not.toContain('miniprogram/wxa.setup.js');
      expect(fs.existsSync(path.join(projectRoot, 'miniprogram/private.wx1234567890abcdef.key'))).toBe(true);
    } finally {
      await manager.shutdown();
    }
  });

  it('工作台管理员同步私钥，只返回指纹且远端权限 0600', async () => {
    const { baseUrl, dataDir: runnerData } = await startRunner(new RecordingExecutor(), { installKey: false });
    const { manager, projectId, dataDir } = setupProject();
    const wechat = new WechatCi(manager, dataDir, { env: env(baseUrl) });
    const app = createApp({ manager, webDir: path.join(dataDir, 'no-web'), wechat });
    const server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect((await wechat.status(projectId)).keyConfigured).toBe(false);

      const denied = await fetch(`${base}/api/projects/${projectId}/wechat/key/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true })
      });
      expect(denied.status).toBe(403);

      const noConfirm = await fetch(`${base}/api/projects/${projectId}/wechat/key/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wxa-confirm-flow': 'admin-ui' },
        body: JSON.stringify({ confirm: false })
      });
      expect(noConfirm.status).toBe(400);

      const response = await fetch(`${base}/api/projects/${projectId}/wechat/key/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wxa-confirm-flow': 'admin-ui' },
        body: JSON.stringify({ confirm: true })
      });
      expect(response.status).toBe(200);
      const result = await response.json() as Record<string, any>;
      expect(result.ok).toBe(true);
      expect(result.appid).toBe(APPID);
      expect(result.keyFingerprint).toMatch(/^[0-9a-f]{12}$/);
      expect(JSON.stringify(result)).not.toContain('BEGIN');

      const after = await wechat.status(projectId);
      expect(after.keyConfigured).toBe(true);
      expect(after.keyFingerprint).toBe(result.keyFingerprint);
      const remoteKey = path.join(runnerData, 'keys', `${APPID}.key`);
      expect(fs.statSync(remoteKey).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(remoteKey, 'utf8')).toContain('BEGIN');

      const auditDir = path.join(dataDir, 'wechat', 'audit');
      const audit = fs.readdirSync(auditDir)
        .map(file => fs.readFileSync(path.join(auditDir, file), 'utf8'))
        .join('\n');
      expect(audit).toContain('key:sync');
      expect(audit).not.toContain('BEGIN PRIVATE KEY');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await manager.shutdown();
    }
  });

  it('真实操作门禁：一次性授权、管理员确认、管理端认证、AppID 白名单和远程配置', async () => {
    const { baseUrl } = await startRunner(new RecordingExecutor());
    const { manager, projectId, dataDir } = setupProject();
    try {
      const valid = new WechatCi(manager, dataDir, { env: env(baseUrl) });
      await expect(valid.preview(projectId, { real: true, confirm: true })).rejects.toThrow(/一次性任务授权/);
      await expect(valid.preview(projectId, { real: true, confirm: false })).rejects.toThrow(/工作台确认/);

      const authorization = valid.createAuthorization(projectId, { action: 'preview', desc: '授权描述' });
      await expect(valid.preview(projectId, {
        desc: '不同描述', real: true, confirm: true, authorizationId: authorization.id
      })).rejects.toThrow(/不匹配/);
      // 不匹配不会消耗授权，仍可用于匹配的操作
      const matched = await valid.preview(projectId, {
        desc: '授权描述', real: true, confirm: true, authorizationId: authorization.id
      });
      expect(matched.mode).toBe('remote');

      const noConsoleAuth = new WechatCi(manager, dataDir, { env: env(baseUrl, { WXA_CONSOLE_TOKEN: '' }) });
      await expect(noConsoleAuth.preview(projectId, { real: true, confirm: true })).rejects.toThrow(/管理 API 未启用认证/);

      const noAllow = new WechatCi(manager, dataDir, { env: env(baseUrl, { WXA_WECHAT_CI_ALLOWED_APPIDS: '' }) });
      const noAllowStatus = await noAllow.status(projectId);
      expect(noAllowStatus.appidAllowed).toBe(false);
      await expect(noAllow.preview(projectId, { real: true, confirm: true })).rejects.toThrow(/WXA_WECHAT_CI_ALLOWED_APPIDS/);

      const disabled = new WechatCi(manager, dataDir, { env: env(baseUrl, { WXA_WECHAT_CI_ENABLE: '0' }) });
      expect((await disabled.status(projectId)).mode).toBe('dry-run');
      await expect(disabled.preview(projectId, { real: true, confirm: true })).rejects.toThrow(/WXA_WECHAT_CI_ENABLE/);

      const noRemote = new WechatCi(manager, dataDir, { env: env('http://127.0.0.1:1', { WXA_WECHAT_CI_REMOTE_TIMEOUT_MS: '1000' }) });
      const unreachable = await noRemote.status(projectId);
      expect(unreachable.remote?.reachable).toBe(false);
      expect(unreachable.uploadEnabled).toBe(false);
    } finally {
      await manager.shutdown();
    }
  });

  it('执行器重启后 NAS 将未完成任务标为 interrupted，不自动重传', async () => {
    const { baseUrl: firstRunner } = await startRunner(new HangingExecutor());
    const { baseUrl: secondRunner } = await startRunner(new RecordingExecutor());
    const { manager, projectId, dataDir } = setupProject();
    try {
      const first = new WechatCi(manager, dataDir, { env: env(firstRunner) });
      const authorization = first.createAuthorization(projectId, { action: 'preview', desc: '中断测试' });
      const submitted = await first.preview(projectId, {
        desc: '中断测试', real: true, confirm: true, authorizationId: authorization.id
      });
      const taskId = String(submitted.taskId);
      expect(taskId).toBeTruthy();

      const second = new WechatCi(manager, dataDir, { env: env(secondRunner) });
      const interrupted = await second.task(projectId, taskId);
      expect(interrupted.status).toBe('interrupted');
      expect(interrupted.error?.message).toMatch(/结果未知|不会自动重试/);
      const history = await second.history(projectId);
      expect(history.find(item => item.taskId === taskId)?.status).toBe('interrupted');
      expect((await second.task(projectId, taskId)).status).toBe('interrupted');
    } finally {
      await manager.shutdown();
    }
  });
});
