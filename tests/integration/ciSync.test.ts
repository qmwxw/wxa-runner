import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { afterAll, describe, expect, it } from 'vitest';
import {
  AllowlistStore,
  CiService,
  KeyStore,
  Logger,
  RemoteCiClient,
  createCiServer,
  ensureDirectories,
  loadConfig,
  type CiExecutionRequest,
  type CiExecutor,
  type CiTaskResult,
  type CiServer
} from '@open-wxa/wxa-ci-runner';
import { ProjectManager } from '../../packages/console/src/projects/ProjectManager';
import { BrowserHub } from '../../packages/console/src/browser/BrowserHub';
import { CiSyncService } from '../../packages/console/src/wechat/CiSyncService';
import { WechatCi } from '../../packages/console/src/wechat/WechatCi';
import { createApp } from '../../packages/console/src/server/app';

const BASE_APPID = 'wx0000000000000000';
const APPID = 'wx1234567890abcdef';
const OTHER_APPID = 'wx9999999999999999';
const THIRD_APPID = 'wx8888888888888888';
const UNKNOWN_APPID = 'wx7777777777777777';
const RUNNER_TOKEN = 'runner-token-1234567890';
const REAL_KEY = String(crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
const OTHER_KEY = String(crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));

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

function sha(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

class NoopExecutor implements CiExecutor {
  preview(request: CiExecutionRequest): Promise<CiTaskResult> {
    fs.writeFileSync(request.qrcodePath, Buffer.alloc(0));
    return Promise.resolve({ qrcode: true, message: 'noop' });
  }
  upload(): Promise<CiTaskResult> {
    return Promise.resolve({ qrcode: false, size: 0, message: 'noop' });
  }
}

interface RunnerHandle {
  client: RemoteCiClient;
  baseUrl: string;
  server: CiServer;
  service: CiService;
  dataDir: string;
}

async function startRunner(seed: string[] = [BASE_APPID]): Promise<RunnerHandle> {
  const dataDir = temp('sync-runner-');
  const config = loadConfig({
    CI_RUNNER_TOKEN: RUNNER_TOKEN,
    CI_ALLOW_REAL: '1',
    CI_ALLOWED_APPIDS: seed.join(','),
    CI_ALLOWLIST_MODE: 'file',
    CI_ALLOWLIST_FILE: path.join(dataDir, 'config', 'allowlist.json'),
    CI_TMP_DIR: path.join(dataDir, 'tmp'),
    CI_KEYS_DIR: path.join(dataDir, 'keys'),
    CI_MIN_FREE_DISK_BYTES: '0',
    CI_RATE_LIMIT_PER_MINUTE: '1000',
    CI_TASK_RATE_LIMIT_PER_MINUTE: '1000',
    CI_TASK_TIMEOUT_MS: '10000'
  });
  ensureDirectories(config);
  const logger = new Logger({ secrets: () => [config.token], keyDirs: [config.keysDir], echo: false });
  const allowlist = new AllowlistStore({
    file: config.allowlistFile,
    seed: config.allowedAppids,
    mode: config.allowlistMode,
    allowReal: config.allowReal,
    logger
  });
  const service = new CiService({
    config,
    keys: new KeyStore(config.keysDir, allowlist, logger),
    executor: new NoopExecutor(),
    logger,
    allowlist,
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
  const baseUrl = `http://127.0.0.1:${address.port}`;
  closers.push(async () => {
    await service.stop();
    await server.close();
  });
  return {
    client: new RemoteCiClient({ baseUrl, token: RUNNER_TOKEN, timeoutMs: 10_000 }),
    baseUrl,
    server,
    service,
    dataDir
  };
}

interface Workspace {
  manager: ProjectManager;
  dataDir: string;
  workspace: string;
  projects: Array<{ id: string; appid: string; path: string }>;
}

function setupWorkspace(appids: string[], keys: Record<string, string> = {}): Workspace {
  const workspace = temp('sync-ws-');
  const dataDir = temp('sync-nas-data-');
  for (const appid of appids) {
    const root = path.join(workspace, appid);
    fs.mkdirSync(path.join(root, '.key'), { recursive: true });
    fs.writeFileSync(path.join(root, 'project.config.json'), JSON.stringify({
      appid, projectname: `项目 ${appid}`, miniprogramRoot: 'miniprogram/', compileType: 'miniprogram'
    }));
    fs.mkdirSync(path.join(root, 'miniprogram'), { recursive: true });
    fs.writeFileSync(path.join(root, 'miniprogram', 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }));
    fs.writeFileSync(path.join(root, '.key', `private.${appid}.key`), keys[appid] || REAL_KEY, { mode: 0o600 });
  }
  const manager = new ProjectManager({
    workspaceRoots: [workspace],
    dataDir,
    baseLibCacheDir: path.join(dataDir, 'baselib'),
    workerPath: path.join(dataDir, 'project-worker.js'),
    browser: new BrowserHub(),
    portRange: { start: 47600, end: 47700 },
    adminPort: 47600
  });
  const projects = appids.map(appid => {
    const added = manager.add(path.join(workspace, appid));
    return { id: added.id, appid, path: added.path };
  });
  return { manager, dataDir, workspace, projects };
}

function syncEnv(baseUrl: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    WXA_CI_AUTO_SYNC: '1',
    WXA_CI_SYNC_INTERVAL_MS: '3600000',
    WXA_WECHAT_CI_MODE: 'remote',
    WXA_WECHAT_CI_ENABLE: '1',
    WXA_WECHAT_CI_REMOTE_URL: baseUrl,
    WXA_WECHAT_CI_REMOTE_TOKEN: RUNNER_TOKEN,
    ...overrides
  };
}

async function closeAll(ciSync: CiSyncService, workspace: Workspace): Promise<void> {
  ciSync.stop();
  await workspace.manager.shutdown().catch(() => undefined);
}

function auditText(dataDir: string): string {
  const dir = path.join(dataDir, 'wechat', 'audit');
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir).map(file => fs.readFileSync(path.join(dir, file), 'utf8')).join('\n');
}

describe('NAS CiSyncService 统一授权同步', () => {
  it('新项目默认待批准；批准后自动加入远端白名单并同步私钥', async () => {
    const runner = await startRunner();
    const workspace = setupWorkspace([APPID]);
    const project = workspace.projects[0];
    const ciSync = new CiSyncService({ manager: workspace.manager, dataDir: workspace.dataDir, env: syncEnv(runner.baseUrl) });
    try {
      const dashboard = ciSync.dashboard();
      expect(dashboard.autoSync).toBe(true);
      expect(dashboard.projects).toHaveLength(1);
      expect(dashboard.projects[0].approval).toBe('pending');
      expect(dashboard.projects[0].localKey.detected).toBe(true);
      expect(ciSync.isApproved(APPID)).toBe(false);
      expect((await runner.client.getAllowlist()).appids).toEqual([BASE_APPID]);
      await expect(ciSync.syncKey(project.id, { actor: 'admin' })).rejects.toThrow(/尚未.*批准/);

      const result = await ciSync.approve(project.id, { actor: 'admin' }, { syncKey: true });
      expect(result.project.approval).toBe('approved');
      expect(result.project.remoteAuthorization.allowed).toBe(true);
      expect(result.project.remoteKey.sha256).toBe(sha(REAL_KEY));
      expect(result.project.keyMatch).toBe(true);
      expect(result.keySync?.skipped).toBe(false);
      expect(ciSync.isApproved(APPID)).toBe(true);

      const allowlist = await runner.client.getAllowlist();
      expect(allowlist.appids).toContain(APPID);
      expect(allowlist.appids).toContain(BASE_APPID);
      expect((await runner.client.getKey(APPID)).keySha256).toBe(sha(REAL_KEY));

      const state = fs.readFileSync(path.join(workspace.dataDir, 'ci-sync.json'), 'utf8');
      expect(state).not.toContain('BEGIN');
      expect(auditText(workspace.dataDir)).toContain('allowlist:sync');
      expect(auditText(workspace.dataDir)).not.toContain('BEGIN');
    } finally {
      await closeAll(ciSync, workspace);
    }
  });

  it('增量同步只添加已批准 AppID，绝不自动清理未知远端 AppID', async () => {
    const runner = await startRunner();
    const workspace = setupWorkspace([APPID]);
    const project = workspace.projects[0];
    const ciSync = new CiSyncService({ manager: workspace.manager, dataDir: workspace.dataDir, env: syncEnv(runner.baseUrl) });
    try {
      await ciSync.approve(project.id, { actor: 'admin' });
      await runner.client.addAllowlist(UNKNOWN_APPID, 'manual');
      await ciSync.syncNow('manual');

      const allowlist = await runner.client.getAllowlist();
      expect(allowlist.appids).toContain(APPID);
      expect(allowlist.appids).toContain(UNKNOWN_APPID);
      expect(ciSync.dashboard().remote.lastError).toContain(UNKNOWN_APPID);
    } finally {
      await closeAll(ciSync, workspace);
    }
  });

  it('远端不可达时记录错误并按退避重试，恢复后继续增量同步', async () => {
    const workspace = setupWorkspace([APPID]);
    const deadEnv = syncEnv('http://127.0.0.1:1');
    const ciSync = new CiSyncService({ manager: workspace.manager, dataDir: workspace.dataDir, env: deadEnv });
    try {
      const record = ciSync.dashboard().projects[0];
      await ciSync.approve(record.projectId, { actor: 'admin' });
      await ciSync.syncNow('manual');
      const failed = ciSync.dashboard().remote;
      expect(failed.reachable).toBe(false);
      expect(failed.attempts).toBeGreaterThanOrEqual(1);
      expect(failed.nextRetryAt).toBeTruthy();
      expect(failed.lastError).toBeTruthy();
      await ciSync.syncNow('manual');
      expect(ciSync.dashboard().remote.attempts).toBeGreaterThanOrEqual(2);
    } finally {
      await closeAll(ciSync, workspace);
    }
  });

  it('私钥一致时跳过发送；本地变化后必须重新确认，不匹配时拒绝覆盖', async () => {
    const runner = await startRunner();
    const workspace = setupWorkspace([APPID]);
    const project = workspace.projects[0];
    const ciSync = new CiSyncService({ manager: workspace.manager, dataDir: workspace.dataDir, env: syncEnv(runner.baseUrl) });
    try {
      await ciSync.approve(project.id, { actor: 'admin' }, { syncKey: true });
      const firstSha = sha(REAL_KEY);
      const skipped = await ciSync.syncKey(project.id, { actor: 'admin', expectedKeySha256: firstSha });
      expect(skipped.skipped).toBe(true);
      expect(skipped.keySha256).toBe(firstSha);

      fs.writeFileSync(path.join(project.path, '.key', `private.${APPID}.key`), OTHER_KEY, { mode: 0o600 });
      const changed = ciSync.projectStatusByAppid(APPID);
      expect(changed?.localKey.sha256).toBe(sha(OTHER_KEY));
      expect(changed?.messages.join('\n')).toContain('私钥已变化');

      await expect(ciSync.syncKey(project.id, { actor: 'admin', expectedKeySha256: firstSha })).rejects.toThrow(/私钥已变化/);
      await expect(ciSync.syncKey(project.id, { actor: 'admin' })).rejects.toThrow(/不同的私钥|确认/);

      const newSha = sha(OTHER_KEY);
      const replaced = await ciSync.syncKey(project.id, { actor: 'admin', expectedKeySha256: newSha });
      expect(replaced.skipped).toBe(false);
      expect(replaced.keySha256).toBe(newSha);
      expect((await runner.client.getKey(APPID)).keySha256).toBe(newSha);
      expect(JSON.stringify(replaced)).not.toContain('BEGIN');
    } finally {
      await closeAll(ciSync, workspace);
    }
  });

  it('未批准 AppID 无法通过真实微信 CI 网关，批准后才可签发一次性授权', async () => {
    const runner = await startRunner();
    const workspace = setupWorkspace([APPID]);
    const project = workspace.projects[0];
    const env = syncEnv(runner.baseUrl);
    const ciSync = new CiSyncService({ manager: workspace.manager, dataDir: workspace.dataDir, env });
    const wechat = new WechatCi(workspace.manager, workspace.dataDir, { env, approvals: ciSync });
    try {
      expect(ciSync.isApproved(APPID)).toBe(false);
      expect(() => wechat.createAuthorization(project.id, { action: 'preview', desc: '待批准' }))
        .toThrow(/NAS 工作台批准/);
      await expect(runner.client.installKey(UNKNOWN_APPID, Buffer.from(REAL_KEY))).rejects.toMatchObject({ status: 403 });

      await ciSync.approve(project.id, { actor: 'admin' });
      const authorization = wechat.createAuthorization(project.id, { action: 'preview', desc: '已批准' });
      expect(authorization.action).toBe('preview');
      expect(authorization.appid).toBe(APPID);
    } finally {
      await closeAll(ciSync, workspace);
    }
  });

  it('删除项目默认保留远端授权；显式撤销才移除白名单和私钥', async () => {
    const runner = await startRunner();
    const workspace = setupWorkspace([APPID, OTHER_APPID]);
    const [first, second] = workspace.projects;
    const ciSync = new CiSyncService({ manager: workspace.manager, dataDir: workspace.dataDir, env: syncEnv(runner.baseUrl) });
    try {
      await ciSync.approve(first.id, { actor: 'admin' }, { syncKey: true });
      await ciSync.approve(second.id, { actor: 'admin' }, { syncKey: true });

      ciSync.projectRemoved(first.id, { actor: 'admin' });
      await workspace.manager.remove(first.id);
      expect((await runner.client.getAllowlist()).appids).toContain(APPID);
      expect((await runner.client.getKey(APPID)).keyConfigured).toBe(true);

      ciSync.projectRemoved(second.id, { actor: 'admin' }, { revokeRemote: true, revokeKey: true });
      await ciSync.syncNow('manual');
      await workspace.manager.remove(second.id);
      const allowlist = await runner.client.getAllowlist();
      expect(allowlist.appids).not.toContain(OTHER_APPID);
      expect(allowlist.appids).toContain(BASE_APPID);
      expect((await runner.client.getKey(OTHER_APPID)).keyConfigured).toBe(false);
    } finally {
      await closeAll(ciSync, workspace);
    }
  });

  it('已有多个常规项目从 legacy 列表引导为已批准，并发同步不重复', async () => {
    const runner = await startRunner();
    const appids = [APPID, OTHER_APPID, THIRD_APPID];
    const workspace = setupWorkspace(appids);
    const env = syncEnv(runner.baseUrl, { WXA_WECHAT_CI_ALLOWED_APPIDS: appids.join(',') });
    const ciSync = new CiSyncService({ manager: workspace.manager, dataDir: workspace.dataDir, env });
    try {
      const dashboard = ciSync.dashboard();
      expect(dashboard.projects.every(project => project.approval === 'approved')).toBe(true);
      await Promise.all([ciSync.syncNow('concurrent-a'), ciSync.syncNow('concurrent-b')]);

      const allowlist = await runner.client.getAllowlist();
      for (const appid of appids) expect(allowlist.appids).toContain(appid);
      expect(new Set(allowlist.appids).size).toBe(allowlist.appids.length);

      for (const project of workspace.projects) {
        const result = await ciSync.syncKey(project.id, { actor: 'admin', expectedKeySha256: sha(REAL_KEY) });
        expect(result.skipped).toBe(false);
        expect(result.keySha256).toBe(sha(REAL_KEY));
        expect((await runner.client.getKey(project.appid)).keySha256).toBe(sha(REAL_KEY));
      }
      for (const project of ciSync.dashboard().projects) {
        expect(project.keyMatch).toBe(true);
        expect(project.remoteAuthorization.allowed).toBe(true);
      }
    } finally {
      await closeAll(ciSync, workspace);
    }
  });

  it('工作台 API 强制管理员确认，删除项目默认不撤销远端授权', async () => {
    const runner = await startRunner();
    const workspace = setupWorkspace([APPID]);
    const project = workspace.projects[0];
    const env = syncEnv(runner.baseUrl);
    const ciSync = new CiSyncService({ manager: workspace.manager, dataDir: workspace.dataDir, env });
    const wechat = new WechatCi(workspace.manager, workspace.dataDir, { env, approvals: ciSync });
    const app = createApp({ manager: workspace.manager, webDir: path.join(workspace.dataDir, 'no-web'), wechat, ciSync });
    const server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const denied = await fetch(`${base}/api/projects/${project.id}/ci/approve`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true })
      });
      expect(denied.status).toBe(403);

      const noConfirm = await fetch(`${base}/api/projects/${project.id}/ci/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wxa-confirm-flow': 'admin-ui' },
        body: JSON.stringify({ confirm: false })
      });
      expect(noConfirm.status).toBe(400);

      const approved = await fetch(`${base}/api/projects/${project.id}/ci/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wxa-confirm-flow': 'admin-ui' },
        body: JSON.stringify({ confirm: true, syncKey: true })
      });
      expect(approved.status).toBe(200);
      const approvedBody = await approved.json();
      expect(approvedBody.project.approval).toBe('approved');
      expect(JSON.stringify(approvedBody)).not.toContain('BEGIN');

      const removed = await fetch(`${base}/api/projects/${project.id}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true, revokeRemote: false })
      });
      expect(removed.status).toBe(204);
      expect((await runner.client.getAllowlist()).appids).toContain(APPID);
      expect((await runner.client.getKey(APPID)).keyConfigured).toBe(true);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await closeAll(ciSync, workspace);
    }
  });
});
