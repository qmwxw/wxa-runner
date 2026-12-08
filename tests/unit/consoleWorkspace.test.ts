import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { PathGuard } from '../../packages/console/src/workspace/PathGuard';
import { WorkspaceScanner, parseProject } from '../../packages/console/src/workspace/WorkspaceScanner';
import { ConfigStore } from '../../packages/console/src/config/ConfigStore';
import { PortAllocator } from '../../packages/console/src/runtime/PortAllocator';

const temps: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function write(file: string, content: string | object): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('管理后台工作区边界', () => {
  it('PathGuard 只允许工作区内的真实路径，符号链接跳出也会被拒绝', () => {
    const root = tempDir('wxa-root-');
    const outside = tempDir('wxa-outside-');
    const inside = path.join(root, 'project');
    fs.mkdirSync(inside);
    const link = path.join(root, 'escape');
    fs.symlinkSync(outside, link);
    const guard = new PathGuard([root]);
    expect(guard.resolveExisting(inside)).toBe(fs.realpathSync(inside));
    expect(() => guard.resolveExisting(outside)).toThrow(/不在允许的工作区内/);
    expect(() => guard.resolveExisting(link)).toThrow(/不在允许的工作区内/);
  });

  it('自动识别 project.config.json 和 miniprogramRoot，跳过 node_modules', () => {
    const root = tempDir('wxa-scan-');
    write(path.join(root, 'demo/project.config.json'), { appid: 'wxdemo', projectname: '演示项目', miniprogramRoot: 'miniprogram/' });
    write(path.join(root, 'demo/miniprogram/app.json'), { pages: ['pages/index/index'] });
    write(path.join(root, 'node_modules/fake/project.config.json'), { appid: 'wxfake' });
    write(path.join(root, 'node_modules/fake/app.json'), { pages: [] });
    const guard = new PathGuard([root]);
    const scanner = new WorkspaceScanner(guard);
    const found = scanner.scan();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ name: '演示项目', appid: 'wxdemo', miniprogramRoot: 'miniprogram/' });
    expect(found[0].projectPath).toBe(path.join(fs.realpathSync(root), 'demo/miniprogram'));
    expect(parseProject(found[0].path).projectPath).toBe(found[0].projectPath);
  });

  it('项目配置持久化、更新和损坏恢复', () => {
    const dir = tempDir('wxa-store-');
    const store = new ConfigStore(dir);
    const record = {
      id: 'abc', name: 'A', path: '/w/a', projectPath: '/w/a', miniprogramRoot: './', appid: 'wx1',
      device: 'iphone-x', env: {}, autoStart: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    store.add(record as any);
    expect(store.list()).toHaveLength(1);
    store.update('abc', { name: 'B' });
    expect(new ConfigStore(dir).get('abc')?.name).toBe('B');
    store.remove('abc');
    expect(new ConfigStore(dir).list()).toHaveLength(0);

    fs.writeFileSync(path.join(dir, 'projects.json'), '{bad json');
    expect(new ConfigStore(dir).list()).toHaveLength(0);
    expect(fs.readdirSync(dir).some(name => name.includes('.corrupt-'))).toBe(true);
  });

  it('端口分配避免重复，释放后可以复用', async () => {
    const allocator = new PortAllocator({ start: 49100, end: 49105 }, [49100]);
    const first = await allocator.allocate();
    const second = await allocator.allocate();
    expect(first).not.toBe(second);
    expect(first).toBeGreaterThan(49100);
    allocator.release(first);
    expect(await allocator.allocate(first)).toBe(first);
    allocator.release(second);
  });
});