import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CiService,
  KeyStore,
  Logger,
  TaskStore,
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
import { createProject, png } from '../helpers';

const APPID = 'wx1234567890abcdef';
const RUNNER_TOKEN = 'runner-token-1234567890';
const CONSOLE_TOKEN = 'console-token-1234567890';
const CONFIRM_TOKEN = 'confirm-token-1234567890';
const OTHER_CONFIRM = 'confirm-token-0000000000';
const FAKE_KEY = `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(96)}\n-----END PRIVATE KEY-----\n`;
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

class RecordingExecutor implements CiExecutor {
  readonly extracted: string[][] = [];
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

async function startRunner(executor: CiExecutor): Promise<string> {
  const dataDir = temp('nas-ci-data-');
  const config = loadConfig({
    CI_RUNNER_TOKEN: RUNNER_TOKEN,
    CI_ALLOW_REAL: '1',
    CI_ALLOWED_APPIDS: APPID,
    CI_DATA_DIR: path.join(dataDir, 'data'),
    CI_KEYS_DIR: path.join(dataDir, 'keys'),
    CI_JOBS_DIR: path.join(dataDir, 'jobs'),
    CI_LOGS_DIR: path.join(dataDir, 'logs'),
    CI_MIN_FREE_DISK_BYTES: '0',
    CI_RATE_LIMIT_PER_MINUTE: '1000',
    CI_TASK_RATE_LIMIT_PER_MINUTE: '1000',
    CI_TASK_TIMEOUT_MS: '10000'
  });
  ensureDirectories(config);
  fs.writeFileSync(path.join(config.keysDir, `${APPID}.key`), FAKE_KEY, { mode: 0o600 });
  const logger = new Logger({ dir: config.logsDir, secrets: () => [config.token], keyDirs: [config.keysDir], echo: false });
  const service = new CiService({
    config,
    store: new TaskStore(config.jobsDir, config.version, logger),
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
  return `http://127.0.0.1:${address.port}`;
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
    WXA_WECHAT_CI_CONFIRM_TOKEN: CONFIRM_TOKEN,
    WXA_WECHAT_CI_ALLOWED_APPIDS: APPID,
    WXA_CONSOLE_TOKEN: CONSOLE_TOKEN,
    ...overrides
  };
}

async function waitTask(wechat: WechatCi, projectId: string, taskId: string, timeoutMs = 10_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = await wechat.task(projectId, taskId);
    if (['success', 'failed', 'cancelled', 'interrupted'].includes(task.status)) return task;
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  throw new Error(`远程任务 ${taskId} 等待超时`);
}

describe('NAS → 腾讯云 ci-runner 远程集成', () => {
  it('状态、预览、二维码、上传、历史和密钥隔离', async () => {
    const executor = new RecordingExecutor();
    const baseUrl = await startRunner(executor);
    const { manager, projectId, dataDir, projectRoot } = setupProject();
    try {
      const wechat = new WechatCi(manager, dataDir, { env: env(baseUrl) });
      const status = await wechat.status(projectId);
      expect(status.mode).toBe('remote');
      expect(status.configuredMode).toBe('remote');
      expect(status.uploadEnabled).toBe(true);
      expect(status.appidAllowed).toBe(true);
      expect(status.confirmConfigured).toBe(true);
      expect(status.keyConfigured).toBe(true);
      expect(status.keyFingerprint).toMatch(/^[0-9a-f]{12}$/);
      expect(status.remote?.reachable).toBe(true);
      expect(status.remote?.version).toBeTruthy();

      const dry = await wechat.upload(projectId, { version: '1.0.0', desc: 'dry-run' });
      expect(dry.dryRun).toBe(true);

      const preview = await wechat.preview(projectId, {
        desc: '远程预览', real: true, confirm: true, confirmToken: CONFIRM_TOKEN, actor: 'tester'
      });
      expect(preview.mode).toBe('remote');
      expect(preview.dryRun).toBe(false);
      expect(preview.taskId).toBeTruthy();
      const previewTask = await waitTask(wechat, projectId, String(preview.taskId));
      expect(previewTask.status).toBe('success');
      const qr = await wechat.taskQrcode(projectId, previewTask.id);
      expect(qr.subarray(1, 4).toString()).toBe('PNG');

      const upload = await wechat.upload(projectId, {
        version: '1.0.0-test', desc: '远程开发版本', real: true, confirm: true, confirmToken: CONFIRM_TOKEN, actor: 'tester'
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

  it('真实操作门禁：确认口令、管理端认证、AppID 白名单和远程配置', async () => {
    const baseUrl = await startRunner(new RecordingExecutor());
    const { manager, projectId, dataDir } = setupProject();
    try {
      const valid = new WechatCi(manager, dataDir, { env: env(baseUrl) });
      await expect(valid.preview(projectId, { real: true, confirm: true })).rejects.toThrow(/确认口令/);
      await expect(valid.preview(projectId, { real: true, confirm: true, confirmToken: OTHER_CONFIRM })).rejects.toThrow(/确认口令/);
      await expect(valid.preview(projectId, { real: true, confirm: false, confirmToken: CONFIRM_TOKEN })).rejects.toThrow(/confirm:true/);

      const noConsoleAuth = new WechatCi(manager, dataDir, { env: env(baseUrl, { WXA_CONSOLE_TOKEN: '' }) });
      await expect(noConsoleAuth.preview(projectId, { real: true, confirm: true, confirmToken: CONFIRM_TOKEN })).rejects.toThrow(/管理 API 未启用认证/);

      const noAllow = new WechatCi(manager, dataDir, { env: env(baseUrl, { WXA_WECHAT_CI_ALLOWED_APPIDS: '' }) });
      const noAllowStatus = await noAllow.status(projectId);
      expect(noAllowStatus.appidAllowed).toBe(false);
      await expect(noAllow.preview(projectId, { real: true, confirm: true, confirmToken: CONFIRM_TOKEN })).rejects.toThrow(/WXA_WECHAT_CI_ALLOWED_APPIDS/);

      const disabled = new WechatCi(manager, dataDir, { env: env(baseUrl, { WXA_WECHAT_CI_ENABLE: '0' }) });
      expect((await disabled.status(projectId)).mode).toBe('dry-run');
      await expect(disabled.preview(projectId, { real: true, confirm: true, confirmToken: CONFIRM_TOKEN })).rejects.toThrow(/WXA_WECHAT_CI_ENABLE/);

      const noRemote = new WechatCi(manager, dataDir, { env: env('http://127.0.0.1:1', { WXA_WECHAT_CI_REMOTE_TIMEOUT_MS: '1000' }) });
      const unreachable = await noRemote.status(projectId);
      expect(unreachable.remote?.reachable).toBe(false);
      expect(unreachable.uploadEnabled).toBe(false);
    } finally {
      await manager.shutdown();
    }
  });
});
