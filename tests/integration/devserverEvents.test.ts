import fs from 'fs';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { DevServer, DevServerBuildEvent } from '../../packages/core/src/server/DevServer';
import { createProject, hasToolchain, REPO_ROOT } from '../helpers';

const RUNTIME_DIR = path.join(REPO_ROOT, 'packages/core/dist/runtime');
const ready = hasToolchain() && fs.existsSync(path.join(RUNTIME_DIR, 'host.js'));

describe.skipIf(!ready)('DevServer 结构化事件', () => {
  const servers: DevServer[] = [];

  afterAll(async () => {
    await Promise.allSettled(servers.map(server => server.close()));
  });

  it('依次报告监听、首轮编译、热更新和编译失败', async () => {
    const projectPath = createProject({
      'project.config.json': { appid: 'wxeventtest0000', compileType: 'miniprogram' },
      'app.json': { pages: ['pages/index/index'] },
      'app.js': 'App({});',
      'pages/index/index.json': {},
      'pages/index/index.wxml': '<view id="value">{{value}}</view>',
      'pages/index/index.js': 'Page({ data: { value: 1 } });',
      'pages/index/index.wxss': ''
    });
    const builds: DevServerBuildEvent[] = [];
    const listening: Array<{ url: string; port: number }> = [];
    const server = new DevServer({
      projectPath,
      port: 0,
      watch: true,
      runtimeDir: RUNTIME_DIR,
      logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
      events: {
        onListening: info => listening.push(info),
        onBuild: event => builds.push(event)
      }
    });
    servers.push(server);
    const url = await server.start();

    expect(listening).toHaveLength(1);
    expect(listening[0].url).toBe(url);
    expect(builds[0]).toMatchObject({ ok: true, initial: true, pages: 1 });
    expect(builds[0].durationMs).toBeGreaterThanOrEqual(0);

    fs.writeFileSync(path.join(projectPath, 'pages/index/index.wxml'), '<view id="value">{{value}}!</view>');
    await vi.waitFor(() => {
      expect(builds.some(event => !event.initial && event.ok)).toBe(true);
    }, { timeout: 15000 });

    fs.writeFileSync(path.join(projectPath, 'pages/index/index.wxml'), '<view><text></view>');
    await vi.waitFor(() => {
      expect(builds.some(event => !event.initial && !event.ok)).toBe(true);
    }, { timeout: 15000 });
    const failed = builds.find(event => !event.initial && !event.ok)!;
    expect(failed.error).toBeTruthy();
    expect(failed.files).toContain('pages/index/index.wxml');
  });
});