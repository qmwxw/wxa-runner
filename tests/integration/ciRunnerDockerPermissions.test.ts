/**
 * Docker 集成测试：非 root 用户 + 只读根文件系统 + 宿主机持久化目录。
 *
 * 默认跳过，避免普通测试拉取镜像或依赖 Docker；需要时显式开启：
 *   docker pull node:22-bookworm-slim
 *   WXA_DOCKER_TESTS=1 pnpm vitest run tests/integration/ciRunnerDockerPermissions.test.ts
 *
 * 测试直接 source deploy/lib.sh，验证的是部署脚本真实使用的权限与预检逻辑。
 */
import { spawnSync, type SpawnSyncReturns } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LIB = path.join(REPO_ROOT, 'packages/ci-runner/deploy/lib.sh');
const IMAGE = process.env.WXA_DOCKER_TEST_IMAGE || 'node:22-bookworm-slim';
const PLATFORM = process.env.CI_PLATFORM || 'linux/amd64';
const HOST_UID = typeof process.getuid === 'function' ? process.getuid() : null;

function run(cmd: string, args: string[], timeout = 60000): SpawnSyncReturns<string> {
  return spawnSync(cmd, args, { encoding: 'utf8', timeout });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function bashLib(script: string): SpawnSyncReturns<string> {
  return run('bash', ['-c', [
    'set -euo pipefail',
    `export RUNNER_IMAGE=${shellQuote(IMAGE)}`,
    `export RUNNER_PLATFORM=${shellQuote(PLATFORM)}`,
    `source ${shellQuote(LIB)}`,
    script
  ].join('\n')]);
}

const dockerReady = run('docker', ['info'], 15000).status === 0;
const imageReady = dockerReady && run('docker', ['image', 'inspect', IMAGE], 15000).status === 0;
const enabled = imageReady && process.env.WXA_DOCKER_TESTS === '1';

let imageIds: { uid: number; gid: number } | null = null;
if (enabled) {
  const probe = run('docker', [
    'run', '--rm', '--platform', PLATFORM, '--entrypoint', 'sh', IMAGE, '-c', 'id -u; id -g'
  ]);
  const lines = String(probe.stdout || '').trim().split('\n').map(value => Number(value.trim()));
  if (probe.status === 0 && lines.length >= 2 && lines[0] > 0 && lines[1] >= 0) {
    imageIds = { uid: lines[0], gid: lines[1] };
  }
}

const temps: string[] = [];

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-docker-'));
  temps.push(dir);
  for (const name of ['keys', 'tmp', 'config']) {
    fs.mkdirSync(path.join(dir, name), { mode: 0o700 });
    fs.chmodSync(path.join(dir, name), 0o700);
  }
  return dir;
}

afterAll(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const persistScript = `
const fs = require('fs');
const out = { uid: process.getuid(), gid: process.getgid() };
try {
  fs.writeFileSync('/etc/wxa-forbidden', 'x');
  out.rootWritable = true;
} catch (error) {
  out.rootWritable = false;
  out.rootCode = error.code;
}
const tmp = '/data/config/allowlist.json.tmp-' + process.pid + '-1';
const fd = fs.openSync(tmp, 'wx', 0o600);
fs.writeFileSync(fd, JSON.stringify({ version: 1, appids: ['wx1234567890abcdef'], revision: 1 }) + '\\n');
fs.fsyncSync(fd);
fs.closeSync(fd);
fs.chmodSync(tmp, 0o600);
fs.renameSync(tmp, '/data/config/allowlist.json');
fs.chmodSync('/data/config/allowlist.json', 0o600);
fs.mkdirSync('/data/tmp/summer-cache');
fs.rmdirSync('/data/tmp/summer-cache');
fs.writeFileSync('/data/tmp/probe', 'ok');
fs.unlinkSync('/data/tmp/probe');
console.log(JSON.stringify(out));
`;

describe.skipIf(!enabled || !imageIds)('Docker：非 root + 只读根文件系统 + 宿主机持久化目录', () => {
  const ids = imageIds ?? { uid: -1, gid: -1 };
  const hostCanOwn = imageIds !== null && (HOST_UID === 0 || HOST_UID === ids.uid);

  it('镜像默认以非 root 运行，detect_runtime_ids 探测结果一致', () => {
    const result = bashLib('detect_runtime_ids "$RUNNER_IMAGE"');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`uid=${ids.uid} gid=${ids.gid}`);
  });

  it.skipIf(!hostCanOwn)('只读根文件系统下可写持久化目录并完成 allowlist 原子落盘', () => {
    const root = tempRoot();
    if (HOST_UID === 0) {
      for (const name of ['keys', 'tmp', 'config']) fs.chownSync(path.join(root, name), ids.uid, ids.gid);
    }
    const result = run('docker', [
      'run', '--rm', '--platform', PLATFORM,
      '--read-only',
      `--user`, `${ids.uid}:${ids.gid}`,
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--network', 'none',
      '--tmpfs', '/tmp:rw,noexec,nosuid,size=16m',
      '-v', `${path.join(root, 'config')}:/data/config`,
      '-v', `${path.join(root, 'tmp')}:/data/tmp`,
      '-v', `${path.join(root, 'keys')}:/data/keys`,
      '--entrypoint', 'node', IMAGE, '-e', persistScript
    ]);
    expect(result.status, result.stderr).toBe(0);

    const out = JSON.parse(result.stdout) as { uid: number; gid: number; rootWritable: boolean; rootCode?: string };
    expect(out.uid).toBe(ids.uid);
    expect(out.gid).toBe(ids.gid);
    expect(out.rootWritable).toBe(false);
    expect(out.rootCode).toBe('EROFS');

    const file = path.join(root, 'config', 'allowlist.json');
    const stat = fs.statSync(file);
    expect(stat.uid).toBe(ids.uid);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).appids).toEqual(['wx1234567890abcdef']);
    expect(fs.readdirSync(path.join(root, 'tmp'))).toEqual([]);
  });

  it.skipIf(!hostCanOwn)('prepare_runtime_permissions 只改属主/权限，不改白名单内容', () => {
    const root = tempRoot();
    const file = path.join(root, 'config', 'allowlist.json');
    const content = '{"version":1,"appids":["wx1234567890abcdef"],"revision":7}\n';
    fs.writeFileSync(file, content, { mode: 0o644 });
    fs.chmodSync(file, 0o644);

    const result = bashLib([
      `prepare_runtime_permissions ${shellQuote(root)} ${ids.uid} ${ids.gid}`,
      `preflight_runtime ${shellQuote(root)} ${ids.uid} ${ids.gid}`
    ].join('\n'));
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain('启动前写权限预检通过');

    expect(fs.readFileSync(file, 'utf8')).toBe(content);
    const stat = fs.statSync(file);
    expect(stat.uid).toBe(ids.uid);
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it.skipIf(imageIds === null || HOST_UID === ids.uid)('宿主机目录属主不匹配时预检失败并给出明确原因', () => {
    const root = tempRoot();
    const result = bashLib(`preflight_runtime ${shellQuote(root)} ${ids.uid} ${ids.gid}`);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('启动前写权限预检失败');
    expect(result.stderr).toContain('chmod 777');
  });
});
