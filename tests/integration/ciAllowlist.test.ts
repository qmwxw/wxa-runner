import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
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

const APPID = 'wx1234567890abcdef';
const OTHER_APPID = 'wx9999999999999999';
const THIRD_APPID = 'wx8888888888888888';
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
  allowlistFile: string;
}

async function startRunner(options: {
  dataDir?: string;
  seed?: string[];
  mode?: 'file' | 'env';
  allowReal?: boolean;
} = {}): Promise<RunnerHandle> {
  const dataDir = options.dataDir || temp('allowlist-runner-');
  const config = loadConfig({
    CI_RUNNER_TOKEN: RUNNER_TOKEN,
    CI_ALLOW_REAL: options.allowReal === false ? '0' : '1',
    CI_ALLOWED_APPIDS: (options.seed || []).join(','),
    CI_ALLOWLIST_MODE: options.mode || 'file',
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
    dataDir,
    allowlistFile: config.allowlistFile
  };
}

describe('腾讯云 allowlist 动态白名单', () => {
  it('所有 allowlist 接口都要求独立 CI_RUNNER_TOKEN', async () => {
    const { baseUrl } = await startRunner({ seed: [APPID] });
    const wrong = new RemoteCiClient({ baseUrl, token: 'wrong-token-1234567890' });
    await expect(wrong.getAllowlist()).rejects.toMatchObject({ status: 401 });
    await expect(wrong.addAllowlist(OTHER_APPID)).rejects.toMatchObject({ status: 401 });
    await expect(wrong.removeAllowlist(OTHER_APPID)).rejects.toMatchObject({ status: 401 });
  });

  it('运行时新增/移除立即生效，原子落盘为 0600 并保留 .bak', async () => {
    const { client, allowlistFile } = await startRunner({ seed: [APPID] });
    const initial = await client.getAllowlist();
    expect(initial.source).toBe('file');
    expect(initial.appids).toEqual([APPID]);
    const revision = initial.revision;

    const added = await client.addAllowlist(OTHER_APPID, 'nas-admin');
    expect(added.changed).toBe(true);
    expect(added.allowlist.appids).toContain(OTHER_APPID);
    expect(added.allowlist.revision).toBe(revision + 1);
    expect(added.allowlist.updatedBy).toBe('nas-admin');

    const duplicate = await client.addAllowlist(OTHER_APPID);
    expect(duplicate.changed).toBe(false);
    expect(duplicate.allowlist.revision).toBe(added.allowlist.revision);

    expect(fs.statSync(allowlistFile).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(fs.readFileSync(allowlistFile, 'utf8'));
    expect(saved.version).toBe(1);
    expect(saved.appids).toContain(OTHER_APPID);

    const removed = await client.removeAllowlist(APPID);
    expect(removed.changed).toBe(true);
    expect(removed.allowlist.appids).toEqual([OTHER_APPID]);
    expect(fs.existsSync(`${allowlistFile}.bak`)).toBe(true);

    const removedAgain = await client.removeAllowlist(APPID);
    expect(removedAgain.changed).toBe(false);

    await expect(client.removeAllowlist(OTHER_APPID)).rejects.toMatchObject({ status: 409, code: 'E_ALLOWLIST_EMPTY' });
    expect((await client.getAllowlist()).appids).toEqual([OTHER_APPID]);
  });

  it('重启后从 allowlist.json 恢复，不依赖 env 列表', async () => {
    const dataDir = temp('allowlist-restart-');
    const first = await startRunner({ dataDir, seed: [APPID] });
    await first.client.addAllowlist(OTHER_APPID);
    await first.service.stop();
    await first.server.close();

    const second = await startRunner({ dataDir, seed: [] });
    const restored = await second.client.getAllowlist();
    expect(restored.appids).toEqual([APPID, OTHER_APPID].sort());
    expect(restored.source).toBe('file');
  });

  it('新增白名单后无需重启即可安装私钥，只返回完整 SHA-256，默认拒绝覆盖不同私钥', async () => {
    const { client, dataDir } = await startRunner({ seed: [APPID] });
    const wrong = await client.status(OTHER_APPID);
    expect(wrong.key?.allowed).toBe(false);
    await expect(client.installKey(OTHER_APPID, Buffer.from(REAL_KEY))).rejects.toMatchObject({ status: 403 });

    await client.addAllowlist(OTHER_APPID, 'nas-admin');
    const installed = await client.installKey(OTHER_APPID, Buffer.from(REAL_KEY), 'nas-admin');
    expect(installed.allowed).toBe(true);
    expect(installed.keyConfigured).toBe(true);
    expect(installed.keySha256).toBe(crypto.createHash('sha256').update(REAL_KEY).digest('hex'));
    expect(installed.keyFingerprint).toBe(installed.keySha256!.slice(0, 12));
    expect(JSON.stringify(installed)).not.toContain('BEGIN');

    const keyFile = path.join(dataDir, 'keys', `${OTHER_APPID}.key`);
    expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    expect((await client.getKey(OTHER_APPID)).keySha256).toBe(installed.keySha256);

    const guarded = await fetch(`http://127.0.0.1:${new URL(client.baseUrl).port}/api/v1/keys/${OTHER_APPID}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${RUNNER_TOKEN}`,
        'content-type': 'application/x-pem-file',
        'x-wxa-operator': 'nas-admin'
      },
      body: OTHER_KEY
    });
    expect(guarded.status).toBe(409);
    expect((await guarded.json()).error.code).toBe('E_KEY_EXISTS');
    expect(fs.readFileSync(keyFile, 'utf8')).toContain('BEGIN PRIVATE KEY');

    const replaced = await client.installKey(OTHER_APPID, Buffer.from(OTHER_KEY), 'nas-admin');
    expect(replaced.keySha256).toBe(crypto.createHash('sha256').update(OTHER_KEY).digest('hex'));

    const deleted = await client.deleteKey(OTHER_APPID, 'nas-admin');
    expect(deleted.keyRemoved).toBe(true);
    expect(deleted.keySha256).toBe(replaced.keySha256);
    expect((await client.getKey(OTHER_APPID)).keyConfigured).toBe(false);
  });

  it('env 模式白名单只读，作为应急回滚', async () => {
    const { client } = await startRunner({ seed: [APPID], mode: 'env' });
    const snapshot = await client.getAllowlist();
    expect(snapshot.source).toBe('env');
    await expect(client.addAllowlist(THIRD_APPID)).rejects.toMatchObject({ status: 409, code: 'E_ALLOWLIST_READONLY' });
    await expect(client.removeAllowlist(APPID)).rejects.toMatchObject({ status: 409, code: 'E_ALLOWLIST_READONLY' });
  });
});
