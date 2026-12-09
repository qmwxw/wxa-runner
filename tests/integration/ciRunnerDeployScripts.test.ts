/**
 * 部署脚本静态约束（不需要 Docker）。
 * 动态权限行为见 ciRunnerDockerPermissions.test.ts。
 */
import { spawnSync, type SpawnSyncReturns } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEPLOY = path.join(REPO_ROOT, 'packages/ci-runner/deploy');
const LIB = path.join(DEPLOY, 'lib.sh');
const SCRIPTS = ['tencent-install.sh', 'tencent-update.sh', 'lib.sh'];

function read(name: string): string {
  return fs.readFileSync(path.join(DEPLOY, name), 'utf8');
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function bashLib(script: string): SpawnSyncReturns<string> {
  return spawnSync('bash', ['-c', `set -euo pipefail\nsource ${shellQuote(LIB)}\n${script}`], { encoding: 'utf8' });
}

describe('腾讯云部署脚本权限约束', () => {
  it('脚本语法有效', () => {
    for (const name of SCRIPTS) {
      const result = spawnSync('bash', ['-n', path.join(DEPLOY, name)], { encoding: 'utf8' });
      expect(result.status, `${name}: ${result.stderr}`).toBe(0);
    }
  });

  it('不使用 777 或 root 运行规避权限问题', () => {
    for (const name of SCRIPTS) {
      const script = read(name);
      expect(script).not.toMatch(/^\s*(?:sudo\s+)?chmod\s+(?:-[A-Za-z]+\s+)*0?777\b/m);
      expect(script).not.toMatch(/^\s*(?:sudo\s+)?chown\s+-R\s+root\b/m);
      expect(script).not.toMatch(/--user[=\s]+root\b/);
    }
    expect(read('Dockerfile')).not.toMatch(/^USER\s+root\b/m);
  });

  it('首次部署和更新都动态识别运行用户并做写权限预检', () => {
    for (const name of ['tencent-install.sh', 'tencent-update.sh']) {
      const script = read(name);
      expect(script).toContain('detect_runtime_ids');
      expect(script).toContain('prepare_runtime_permissions');
      expect(script).toContain('preflight_runtime');
      expect(script).toContain('rollback_runner');
      expect(script).toContain('show_runner_diagnostics');
      expect(script).not.toMatch(/chown\s+-R\s+1000:1000/);
    }
  });

  it('更新脚本能从旧安装版自升级到源码版本', () => {
    expect(read('tencent-update.sh')).toContain('WXA_UPDATE_REEXEC');
  });

  it('预检覆盖只读根文件系统、非 root、allowlist 和 Summer 编译缓存目录', () => {
    const lib = read('lib.sh');
    expect(lib).toContain('--read-only');
    expect(lib).toContain('--cap-drop ALL');
    expect(lib).toContain('RUNTIME_UID');
    expect(lib).toContain('allowlist.json');
    expect(lib).toContain('.summer-preflight');
    expect(lib).toContain('/app/tmp');
    expect(lib).toContain('/app/config');
    expect(lib).toContain('/app/keys');
  });

  it('prepare_runtime_permissions 只改属主/权限，不改私钥和白名单内容', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-deploy-'));
    try {
      for (const name of ['keys', 'tmp', 'config']) {
        fs.mkdirSync(path.join(root, name), { mode: 0o755 });
        fs.chmodSync(path.join(root, name), 0o755);
      }
      const key = path.join(root, 'keys', 'wx1234567890abcdef.key');
      const allowlist = path.join(root, 'config', 'allowlist.json');
      const stale = path.join(root, 'config', 'allowlist.json.bak');
      const keyContent = '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----\n';
      const allowlistContent = '{"version":1,"appids":["wx1234567890abcdef"],"revision":3}\n';
      fs.writeFileSync(key, keyContent, { mode: 0o644 });
      fs.writeFileSync(allowlist, allowlistContent, { mode: 0o644 });
      fs.writeFileSync(stale, allowlistContent, { mode: 0o644 });

      const uid = process.getuid?.() ?? 0;
      const gid = process.getgid?.() ?? 0;
      const result = bashLib(`prepare_runtime_permissions ${shellQuote(root)} ${uid} ${gid}`);
      expect(result.status, result.stderr).toBe(0);

      expect(fs.readFileSync(key, 'utf8')).toBe(keyContent);
      expect(fs.readFileSync(allowlist, 'utf8')).toBe(allowlistContent);
      expect(fs.readFileSync(stale, 'utf8')).toBe(allowlistContent);
      expect(fs.statSync(key).mode & 0o777).toBe(0o600);
      expect(fs.statSync(allowlist).mode & 0o777).toBe(0o600);
      for (const name of ['keys', 'tmp', 'config']) {
        const stat = fs.statSync(path.join(root, name));
        expect(stat.mode & 0o777).toBe(0o700);
        expect(stat.uid).toBe(uid);
        expect(stat.gid).toBe(gid);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('健康检查地址跟随 .env 的绑定地址和端口', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-deploy-'));
    try {
      const env = path.join(root, '.env');
      fs.writeFileSync(env, 'CI_BIND_IP=10.1.2.3\nCI_PORT=9310\n');
      const result = bashLib(`resolve_health_url ${shellQuote(env)}`);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe('http://10.1.2.3:9310/health');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
