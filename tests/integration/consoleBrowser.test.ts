import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../packages/console/src/server/app';
import { ProjectManager } from '../../packages/console/src/projects/ProjectManager';
import { BrowserHub } from '../../packages/console/src/browser/BrowserHub';
import { createProject, hasToolchain, REPO_ROOT } from '../helpers';

const workerPath = path.join(REPO_ROOT, 'packages/console/dist/project-worker.js');
const ready = hasToolchain() && fs.existsSync(workerPath) && !!process.env.WXA_CDP_URL;

describe.skipIf(!ready)('管理后台：公共浏览器调试会话', () => {
  const temps: string[] = [];
  let workspace = '';
  let dataDir = '';
  let server: http.Server;
  let manager: ProjectManager;
  let base = '';
  let projectId = '';

  beforeAll(async () => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'wxa-console-browser-ws-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wxa-console-browser-data-'));
    temps.push(workspace, dataDir);
    const project = createProject({
      'project.config.json': { appid: 'wxbrowser000000', projectname: '浏览器验收', miniprogramRoot: 'miniprogram/' },
      'miniprogram/app.json': { pages: ['pages/index/index'] },
      'miniprogram/app.js': 'App({});',
      'miniprogram/pages/index/index.json': {},
      'miniprogram/pages/index/index.wxml': '<view id="title">浏览器验收</view><button id="tap" bindtap="tap">点我</button>',
      'miniprogram/pages/index/index.js': 'Page({ data: { count: 0 }, tap() { this.setData({ count: this.data.count + 1 }); } });',
      'miniprogram/pages/index/index.wxss': ''
    });
    fs.cpSync(project, path.join(workspace, 'demo'), { recursive: true });
    manager = new ProjectManager({
      workspaceRoots: [workspace],
      dataDir,
      baseLibCacheDir: path.join(dataDir, 'baselib'),
      workerPath,
      browser: new BrowserHub(),
      portRange: { start: 46200, end: 46300 },
      adminPort: 46200
    });
    const app = createApp({ manager, webDir: path.join(dataDir, 'no-web') });
    server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const added = await (await fetch(`${base}/api/projects`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: path.join(workspace, 'demo') })
    })).json();
    projectId = added.project.id;
    await fetch(`${base}/api/projects/${projectId}/start`, { method: 'POST' });
  }, 60000);

  afterAll(async () => {
    await manager?.shutdown();
    await new Promise<void>(resolve => server?.close(() => resolve()));
    for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('创建独立 browser context，执行断言、脚本和截图，只关闭自己的 context', async () => {
    const started = await (await fetch(`${base}/api/projects/${projectId}/debug/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: 'pages/index/index' })
    })).json();
    expect(started.url).toContain('path=pages%2Findex%2Findex');
    expect(started.console.length).toBeGreaterThan(0);

    const asserted = await (await fetch(`${base}/api/projects/${projectId}/debug/actions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'assert', expression: '!!window.__wxa_test_api__', target: 'host' })
    })).json();
    expect(asserted.result.passed).toBe(true);

    const evaluated = await (await fetch(`${base}/api/projects/${projectId}/debug/actions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'evaluate', script: 'window.__wxa_test_api__.currentPage().path' })
    })).json();
    expect(evaluated.result).toBe('pages/index/index');

    const screenshot = await fetch(`${base}/api/projects/${projectId}/screenshot`);
    expect(screenshot.headers.get('content-type')).toContain('image/png');
    expect((await screenshot.arrayBuffer()).byteLength).toBeGreaterThan(1000);

    const close = await fetch(`${base}/api/projects/${projectId}/debug`, { method: 'DELETE' });
    expect(close.status).toBe(204);

    // 关闭本任务 context 后公共浏览器仍然可用
    const health = await manager.browser.health(true);
    expect(health.ok).toBe(true);
  }, 60000);
});