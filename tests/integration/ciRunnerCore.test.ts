import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { afterAll, describe, expect, it } from 'vitest';
import {
  KeyStore,
  Logger,
  RateLimiter,
  TaskQueue,
  TaskStore,
  assertPackageTreeIsClean,
  buildUploadPackage,
  extractArchive,
  redactText,
  secureEquals
} from '@open-wxa/wxa-ci-runner';

const temps: string[] = [];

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

const FAKE_KEY = `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(96)}\n-----END PRIVATE KEY-----\n`;

afterAll(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tarEntry(name: string, data: Buffer, type = '0'): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, data.length);
  writeOctal(header, 136, 12, 0);
  header[156] = type.charCodeAt(0);
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  header.fill(0x20, 148, 156);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512, 0);
  return Buffer.concat([header, data, padding]);
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  buffer.write(value.toString(8).padStart(length - 1, '0').slice(0, length - 1), offset, 'ascii');
  buffer[offset + length - 1] = 0;
}

describe('ci-runner 归档安全', () => {
  it('打包解包保留 miniprogram_npm 并拒绝路径穿越、链接和扩展头', async () => {
    const root = temp('ci-archive-');
    write(root, 'project.config.json', JSON.stringify({ appid: 'wx1234567890abcdef', miniprogramRoot: 'miniprogram/' }));
    write(root, 'miniprogram/app.json', JSON.stringify({ pages: ['pages/index/index'] }));
    write(root, 'miniprogram/app.js', 'App({});');
    write(root, 'miniprogram/miniprogram_npm/demo/index.js', 'module.exports = 1;');
    write(root, 'miniprogram/.env', 'SECRET=1');
    write(root, 'miniprogram/private.wx1234567890abcdef.key', FAKE_KEY);
    write(root, 'miniprogram/wxa.setup.js', 'module.exports = {};');
    write(root, 'project.private.config.json', '{}');
    write(root, 'cloudfunctions/score/index.js', 'exports.main = () => 1;');
    write(root, '.git/config', 'secret');
    fs.mkdirSync(path.join(root, 'node_modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules/pkg/index.js'), 'x');

    const work = temp('ci-pack-');
    const outFile = path.join(work, 'package.tgz');
    const built = await buildUploadPackage({
      projectRoot: root,
      appid: 'wx1234567890abcdef',
      outFile,
      workDir: work
    });
    expect(built.files).toBeGreaterThan(0);
    expect(built.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.existsSync(built.stagingDir)).toBe(true);
    expect(fs.existsSync(path.join(built.stagingDir, 'miniprogram/miniprogram_npm/demo/index.js'))).toBe(true);
    expect(fs.existsSync(path.join(built.stagingDir, 'miniprogram/.env'))).toBe(false);
    expect(fs.existsSync(path.join(built.stagingDir, 'miniprogram/private.wx1234567890abcdef.key'))).toBe(false);
    expect(fs.existsSync(path.join(built.stagingDir, 'cloudfunctions'))).toBe(false);
    const config = JSON.parse(fs.readFileSync(path.join(built.stagingDir, 'project.config.json'), 'utf8'));
    expect(config.appid).toBe('wx1234567890abcdef');
    expect(config.cloudfunctionRoot).toBeUndefined();

    const extracted = temp('ci-extract-');
    await extractArchive(outFile, extracted);
    expect(fs.existsSync(path.join(extracted, 'miniprogram/miniprogram_npm/demo/index.js'))).toBe(true);
    await assertPackageTreeIsClean(extracted);

    const traversal = path.join(temp('ci-tar-'), 'traversal.tgz');
    fs.writeFileSync(traversal, zlib.gzipSync(Buffer.concat([tarEntry('../escape.txt', Buffer.from('x')), Buffer.alloc(1024)])));
    await expect(extractArchive(traversal, temp('ci-tar-out-'))).rejects.toThrow(/路径穿越/);

    const link = path.join(temp('ci-tar-'), 'link.tgz');
    fs.writeFileSync(link, zlib.gzipSync(Buffer.concat([tarEntry('link', Buffer.from('target'), '2'), Buffer.alloc(1024)])));
    await expect(extractArchive(link, temp('ci-tar-out-'))).rejects.toThrow(/链接/);

    const pax = path.join(temp('ci-tar-'), 'pax.tgz');
    fs.writeFileSync(pax, zlib.gzipSync(Buffer.concat([tarEntry('pax', Buffer.alloc(0), 'x'), Buffer.alloc(1024)])));
    await expect(extractArchive(pax, temp('ci-tar-out-'))).rejects.toThrow(/扩展头/);
  });

  it('打包结果确定，拒绝 AppID 不一致和私钥内容泄漏', async () => {
    const root = temp('ci-pack2-');
    write(root, 'project.config.json', JSON.stringify({ appid: 'wx1234567890abcdef' }));
    write(root, 'app.json', JSON.stringify({ pages: ['pages/index/index'] }));
    write(root, 'app.js', 'App({});');
    write(root, 'leaked.js', FAKE_KEY);
    const work = temp('ci-work-');
    await expect(buildUploadPackage({ projectRoot: root, appid: 'wx0000000000000000', outFile: path.join(work, 'a.tgz'), workDir: work })).rejects.toThrow(/AppID 不一致/);
    await expect(buildUploadPackage({ projectRoot: root, appid: 'wx1234567890abcdef', outFile: path.join(work, 'b.tgz'), workDir: work })).rejects.toThrow(/私钥内容/);
  });
});

describe('ci-runner 密钥、队列与恢复', () => {
  it('KeyStore 只返回指纹，拒绝符号链接和白名单外 AppID', () => {
    const dir = temp('ci-keys-');
    const logger = new Logger({ echo: false });
    fs.writeFileSync(path.join(dir, 'wx1234567890abcdef.key'), FAKE_KEY, { mode: 0o600 });
    fs.symlinkSync(path.join(dir, 'wx1234567890abcdef.key'), path.join(dir, 'wxaaaaaaaaaaaaaaaa.key'));
    const store = new KeyStore(dir, ['wx1234567890abcdef'], logger);
    const status = store.status('wx1234567890abcdef');
    expect(status.keyConfigured).toBe(true);
    expect(status.keyFingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(status.allowed).toBe(true);
    expect(JSON.stringify(status)).not.toContain('BEGIN PRIVATE KEY');
    expect(store.status('wxaaaaaaaaaaaaaaaa').keyConfigured).toBe(false);
    expect(store.status('wxaaaaaaaaaaaaaaaa').keyError).toMatch(/符号链接/);
    expect(() => store.require('wxffffffffffffffff')).toThrow(/白名单/);
  });

  it('TaskStore 重启后把运行中任务标成 interrupted，并恢复有包的 pending 任务', () => {
    const jobs = temp('ci-jobs-');
    const logger = new Logger({ echo: false });
    const store = new TaskStore(jobs, '0.1.0', logger);
    const running = store.create({ id: store.newId(), appid: 'wx1234567890abcdef', action: 'upload', version: '1.0.0', desc: 'x', cancelRequested: false, runnerVersion: '0.1.0', createdAt: '', updatedAt: '' } as any);
    store.update(running.id, { status: 'running' });
    const pending = store.create({ id: store.newId(), appid: 'wx1234567890abcdef', action: 'preview', idempotencyKey: null, requestHash: null, createdAt: '', updatedAt: '' } as any);
    fs.writeFileSync(store.packagePath(pending.id), 'pkg');

    const reopened = new TaskStore(jobs, '0.1.0', logger);
    const resumable = reopened.recoverPending();
    expect(reopened.get(running.id)?.status).toBe('interrupted');
    expect(resumable.map(task => task.id)).toContain(pending.id);
    expect(reopened.get(pending.id)?.status).toBe('pending');
  });

  it('FIFO 队列并发 1 且不重复入队', async () => {
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const queue = new TaskQueue(1, async id => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(id);
      await gate;
      active -= 1;
    });
    queue.push('a');
    queue.push('b');
    queue.push('b');
    queue.push('c');
    expect(queue.pendingCount).toBe(2);
    expect(queue.runningCount).toBe(1);
    release();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(maxActive).toBe(1);
    expect(order).toEqual(['a', 'b', 'c']);
  });
});

describe('ci-runner 安全工具', () => {
  it('常量时间比较、限流和脱敏', async () => {
    expect(secureEquals('confirm-token-123456', 'confirm-token-123456')).toBe(true);
    expect(secureEquals('confirm-token-123456', 'confirm-token-123457')).toBe(false);
    const limiter = new RateLimiter(2, 60_000);
    expect(limiter.check('ip').allowed).toBe(true);
    expect(limiter.check('ip').allowed).toBe(true);
    expect(limiter.check('ip').allowed).toBe(false);
    const text = redactText('token=abc123 Bearer xyz KEYFILE wx1234567890abcdef.key', ['abc123'], ['/secret/keys']);
    expect(text).not.toContain('abc123');
    expect(text).not.toContain('xyz');
    expect(text).not.toContain('wx1234567890abcdef.key');
  });
});
