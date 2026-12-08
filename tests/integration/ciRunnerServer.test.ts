import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CiService,
  KeyStore,
  Logger,
  MiniprogramCiExecutor,
  RemoteCiClient,
  TaskStore,
  buildUploadPackage,
  createCiServer,
  ensureDirectories,
  loadConfig,
  type CiExecutionRequest,
  type CiExecutor,
  type CiTaskResult,
  type CiServer
} from '@open-wxa/wxa-ci-runner';

const APPID = 'wx1234567890abcdef';
const OTHER_APPID = 'wx9999999999999999';
const TOKEN = 'runner-token-1234567890';
const FAKE_KEY = `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(96)}\n-----END PRIVATE KEY-----\n`;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==',
  'base64'
);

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

function write(root: string, relative: string, content = ''): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

class FakeExecutor implements CiExecutor {
  readonly seen: Array<{ action: string; files: string[] }> = [];
  uploadGate: Promise<void> | null = null;
  releaseUpload: (() => void) | null = null;

  preview(request: CiExecutionRequest): Promise<CiTaskResult> {
    fs.writeFileSync(request.qrcodePath, PNG);
    request.onProgress(50, 'fake preview');
    this.seen.push({ action: 'preview', files: fs.readdirSync(request.projectPath) });
    return Promise.resolve({ qrcode: true, message: 'fake preview ok' });
  }

  async upload(request: CiExecutionRequest): Promise<CiTaskResult> {
    this.seen.push({ action: 'upload', files: fs.readdirSync(request.projectPath) });
    request.onProgress(40, 'fake upload');
    if (this.uploadGate) await this.uploadGate;
    return { qrcode: false, size: 123, message: 'fake upload ok' };
  }
}

async function buildProject(appid = APPID): Promise<{ projectRoot: string; packageFile: string; sha256: string; bytes: number; files: number }> {
  const projectRoot = temp('ci-project-');
  write(projectRoot, 'project.config.json', JSON.stringify({ appid, miniprogramRoot: 'miniprogram/', compileType: 'miniprogram' }));
  write(projectRoot, 'miniprogram/app.json', JSON.stringify({ pages: ['pages/index/index'] }));
  write(projectRoot, 'miniprogram/app.js', 'App({ ok: true });');
  write(projectRoot, 'miniprogram/pages/index/index.js', 'Page({});');
  write(projectRoot, 'miniprogram/secret.key', FAKE_KEY);
  write(projectRoot, 'miniprogram/.env', 'TOKEN=secret');
  write(projectRoot, 'miniprogram/wxa.setup.js', 'module.exports = {};');
  write(projectRoot, 'miniprogram/miniprogram_npm/demo/index.js', 'module.exports = 1;');
  const work = temp('ci-build-');
  const outFile = path.join(work, 'package.tgz');
  const built = await buildUploadPackage({ projectRoot, appid, outFile, workDir: work, limits: { maxCompressedBytes: 4 * 1024 * 1024, maxUncompressedBytes: 8 * 1024 * 1024, maxFiles: 1000, maxFileBytes: 1024 * 1024 } });
  return { projectRoot, packageFile: outFile, sha256: built.sha256, bytes: built.compressedBytes, files: built.files };
}

async function startRunner(options: { executor?: CiExecutor; taskLimit?: number } = {}): Promise<{
  client: RemoteCiClient;
  server: CiServer;
  service: CiService;
  baseUrl: string;
  dataDir: string;
}> {
  const dataDir = temp('ci-data-');
  const env: NodeJS.ProcessEnv = {
    CI_RUNNER_TOKEN: TOKEN,
    CI_ALLOW_REAL: '1',
    CI_ALLOWED_APPIDS: `${APPID},${OTHER_APPID}`,
    CI_DATA_DIR: path.join(dataDir, 'data'),
    CI_KEYS_DIR: path.join(dataDir, 'keys'),
    CI_JOBS_DIR: path.join(dataDir, 'jobs'),
    CI_LOGS_DIR: path.join(dataDir, 'logs'),
    CI_MIN_FREE_DISK_BYTES: '0',
    CI_RATE_LIMIT_PER_MINUTE: '1000',
    CI_TASK_RATE_LIMIT_PER_MINUTE: String(options.taskLimit ?? 1000),
    CI_TASK_TIMEOUT_MS: '10000'
  };
  const config = loadConfig(env);
  ensureDirectories(config);
  for (const appid of [APPID, OTHER_APPID]) {
    fs.writeFileSync(path.join(config.keysDir, `${appid}.key`), FAKE_KEY, { mode: 0o600 });
  }
  const logger = new Logger({ dir: config.logsDir, secrets: () => [config.token], keyDirs: [config.keysDir], echo: false });
  const store = new TaskStore(config.jobsDir, config.version, logger);
  const keys = new KeyStore(config.keysDir, config.allowedAppids, logger);
  const service = new CiService({
    config,
    store,
    keys,
    executor: options.executor || new MiniprogramCiExecutor(),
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
  const baseUrl = `http://127.0.0.1:${address.port}`;
  closers.push(async () => {
    await service.stop();
    await server.close();
  });
  return { client: new RemoteCiClient({ baseUrl, token: TOKEN, timeoutMs: 10_000 }), server, service, baseUrl, dataDir };
}

async function waitTerminal(client: RemoteCiClient, taskId: string, timeoutMs = 10_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = await client.getTask(taskId);
    if (['success', 'failed', 'cancelled', 'interrupted'].includes(task.status)) return task;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`task ${taskId} timeout`);
}

describe('wechat-ci-runner HTTP 集成', () => {
  it('Bearer 认证、预览任务和二维码', async () => {
    const executor = new FakeExecutor();
    const { client, baseUrl } = await startRunner({ executor });
    const pkg = await buildProject();
    const health = await client.health();
    expect(health.ok).toBe(true);
    expect(health.service).toBe('wechat-ci-runner');

    const wrong = new RemoteCiClient({ baseUrl, token: 'wrong-token-1234567890' });
    await expect(wrong.status()).rejects.toMatchObject({ status: 401 });

    const submitted = await client.submitTask({
      appid: APPID, action: 'preview', desc: 'preview', packagePath: pkg.packageFile, sha256: pkg.sha256, bytes: pkg.bytes, files: pkg.files
    });
    expect(submitted.deduplicated).toBe(false);
    const task = await waitTerminal(client, submitted.task.id);
    expect(task.status).toBe('success');
    expect(task.result?.qrcode).toBe(true);
    const qr = await client.qrcode(task.id);
    expect(qr.subarray(1, 4).toString()).toBe('PNG');
    expect(executor.seen[0].files).toContain('project.config.json');
    expect(fs.readdirSync(path.join(pkg.projectRoot, 'miniprogram'))).toContain('secret.key');
  });

  it('幂等、重复防护、force、AppID 不一致和非法包', async () => {
    const { client } = await startRunner({ executor: new FakeExecutor() });
    const pkg = await buildProject();
    const input = {
      appid: APPID, action: 'preview' as const, desc: 'idem', packagePath: pkg.packageFile,
      sha256: pkg.sha256, bytes: pkg.bytes, files: pkg.files
    };
    const first = await client.submitTask({ ...input, idempotencyKey: 'idem-1' });
    await waitTerminal(client, first.task.id);
    const second = await client.submitTask({ ...input, idempotencyKey: 'idem-1' });
    expect(second.deduplicated).toBe(true);
    expect(second.task.id).toBe(first.task.id);

    const changed = await buildProject();
    fs.writeFileSync(path.join(changed.projectRoot, 'miniprogram/app.js'), 'App({ changed: 1 });');
    const work = temp('ci-changed-');
    const changedBuilt = await buildUploadPackage({ projectRoot: changed.projectRoot, appid: APPID, outFile: path.join(work, 'changed.tgz'), workDir: work });
    await expect(client.submitTask({
      ...input, packagePath: path.join(work, 'changed.tgz'), sha256: changedBuilt.sha256, bytes: changedBuilt.compressedBytes,
      idempotencyKey: 'idem-1'
    })).rejects.toMatchObject({ status: 409, code: 'E_IDEMPOTENCY_MISMATCH' });

    const duplicate = await client.submitTask(input);
    expect(duplicate.deduplicated).toBe(true);
    const forced = await client.submitTask({ ...input, force: true });
    expect(forced.deduplicated).toBe(false);
    expect(forced.task.id).not.toBe(first.task.id);

    const mismatch = await client.submitTask({
      appid: OTHER_APPID, action: 'preview', desc: 'mismatch', packagePath: pkg.packageFile, sha256: pkg.sha256, bytes: pkg.bytes
    });
    const mismatchTask = await waitTerminal(client, mismatch.task.id);
    expect(mismatchTask.status).toBe('failed');
    expect(mismatchTask.error?.code).toBe('E_APPID_MISMATCH');

    const junk = path.join(temp('ci-junk-'), 'junk.tgz');
    fs.writeFileSync(junk, 'not a tar.gz');
    const invalid = await client.submitTask({ appid: APPID, action: 'preview', desc: 'junk', packagePath: junk, sha256: '', bytes: fs.statSync(junk).size });
    const invalidTask = await waitTerminal(client, invalid.task.id);
    expect(invalidTask.status).toBe('failed');
    expect(invalidTask.error?.code).toBe('E_ARCHIVE_INVALID');
  });

  it('队列并发 1，排队任务可取消，运行中上传完成后队列继续', async () => {
    const executor = new FakeExecutor();
    executor.uploadGate = new Promise(resolve => { executor.releaseUpload = resolve; });
    const { client } = await startRunner({ executor });
    const pkg = await buildProject();
    const first = await client.submitTask({
      appid: APPID, action: 'upload', version: '1.0.0', desc: 'first', packagePath: pkg.packageFile, sha256: pkg.sha256, bytes: pkg.bytes
    });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const task = await client.getTask(first.task.id);
      if (task.status === 'running') break;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    const second = await client.submitTask({
      appid: APPID, action: 'upload', version: '1.0.0', desc: 'second', packagePath: pkg.packageFile, sha256: pkg.sha256, bytes: pkg.bytes
    });
    expect(second.task.status).toBe('pending');
    const cancelled = await client.cancelTask(second.task.id);
    expect(cancelled.task.status).toBe('cancelled');
    executor.releaseUpload?.();
    const done = await waitTerminal(client, first.task.id);
    expect(done.status).toBe('success');
  });

  it('任务上传限流', async () => {
    const { client } = await startRunner({ executor: new FakeExecutor(), taskLimit: 1 });
    const pkg = await buildProject();
    const input = {
      appid: APPID, action: 'preview' as const, desc: 'rate', packagePath: pkg.packageFile,
      sha256: pkg.sha256, bytes: pkg.bytes, files: pkg.files
    };
    await client.submitTask(input);
    await expect(client.submitTask({ ...input, desc: 'rate-2' })).rejects.toMatchObject({ status: 429, code: 'E_RATE_LIMITED' });
  });
});
