import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../packages/console/src/server/app';
import { ProjectManager } from '../../packages/console/src/projects/ProjectManager';
import { BrowserHub } from '../../packages/console/src/browser/BrowserHub';
import { createProject, hasToolchain, REPO_ROOT } from '../helpers';

const workerPath = path.join(REPO_ROOT, 'packages/console/dist/project-worker.js');
const ready = hasToolchain() && fs.existsSync(workerPath);

describe.skipIf(!ready)('管理后台：多项目进程管理', () => {
  const temps: string[] = [];
  let workspace = '';
  let dataDir = '';
  let server: http.Server;
  let manager: ProjectManager;
  let base = '';

  beforeAll(async () => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'wxa-console-ws-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wxa-console-data-'));
    temps.push(workspace, dataDir);
    const project = createProject({
      'project.config.json': { appid: 'wxconsole000000', projectname: '控制台测试', miniprogramRoot: 'miniprogram/' },
      'miniprogram/app.json': { pages: ['pages/index/index'] },
      'miniprogram/app.js': 'App({});',
      'miniprogram/pages/index/index.json': {},
      'miniprogram/pages/index/index.wxml': '<view id="title">控制台测试</view>',
      'miniprogram/pages/index/index.js': 'Page({ data: { title: "控制台测试" } });',
      'miniprogram/pages/index/index.wxss': ''
    });
    fs.cpSync(project, path.join(workspace, 'demo'), { recursive: true });
    manager = new ProjectManager({
      workspaceRoots: [workspace],
      dataDir,
      baseLibCacheDir: path.join(dataDir, 'baselib'),
      workerPath,
      browser: new BrowserHub(),
      portRange: { start: 46000, end: 46100 },
      adminPort: 46000
    });
    const app = createApp({ manager, webDir: path.join(dataDir, 'no-web') });
    server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await manager?.shutdown();
    await new Promise<void>(resolve => server?.close(() => resolve()));
    for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('无 Token 请求管理 API 直接可用', async () => {
    const health = await fetch(`${base}/api/health`);
    expect(health.status).toBe(200);
    const projects = await fetch(`${base}/api/projects`);
    expect(projects.status).toBe(200);
    expect((await projects.json()).projects).toEqual([]);
    const workspace = await fetch(`${base}/api/workspace`);
    expect(workspace.status).toBe(200);
  });

  it('发现、启动、读取页面、停止并清理项目进程', async () => {
    const discovered = await (await fetch(`${base}/api/projects/discover`, { method: 'POST' })).json();
    expect(discovered.projects).toHaveLength(1);
    expect(discovered.projects[0]).toMatchObject({ name: '控制台测试', appid: 'wxconsole000000' });

    const added = await (await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: discovered.projects[0].path })
    })).json();
    const id = added.project.id;

    const started = await (await fetch(`${base}/api/projects/${id}/start`, { method: 'POST' })).json();
    expect(started.project.state).toBe('running');
    expect(started.project.lastBuild).toMatchObject({ ok: true, pages: 1 });
    expect(started.project.pid).toBeGreaterThan(0);
    expect(started.project.previewUrl).toMatch(new RegExp(`:${started.project.port}/$`));

    const info = await (await fetch(`http://127.0.0.1:${started.project.port}/__wxa__/app-info.json`)).json();
    expect(info.appid).toBe('wxconsole000000');
    expect(info.pages).toEqual(['pages/index/index']);

    const pages = await (await fetch(`${base}/api/projects/${id}/pages`)).json();
    expect(pages.pages).toEqual(['pages/index/index']);

    const stopped = await (await fetch(`${base}/api/projects/${id}/stop`, { method: 'POST' })).json();
    expect(stopped.project.state).toBe('stopped');

    const removed = await fetch(`${base}/api/projects/${id}`, { method: 'DELETE' });
    expect(removed.status).toBe(204);
  }, 60000);


  it('子进程异常退出后自动重启并保留端口', async () => {
    const discovered = await (await fetch(`${base}/api/projects/discover`, { method: 'POST' })).json();
    const added = await (await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: discovered.projects[0].path })
    })).json();
    const id = added.project.id;
    const started = await (await fetch(`${base}/api/projects/${id}/start`, { method: 'POST' })).json();
    const port = started.project.port;
    process.kill(started.project.pid, 'SIGKILL');

    await vi.waitFor(async () => {
      const status = await (await fetch(`${base}/api/projects/${id}`)).json();
      expect(status.project.state).toBe('running');
      expect(status.project.restarts).toBeGreaterThanOrEqual(1);
      expect(status.project.port).toBe(port);
    }, { timeout: 20000, interval: 500 });

    await fetch(`${base}/api/projects/${id}/stop`, { method: 'POST' });
    await fetch(`${base}/api/projects/${id}`, { method: 'DELETE' });
  }, 40000);

  it('工作区之外的路径被拒绝', async () => {
    const response = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/etc' })
    });
    expect(response.status).toBe(500);
    expect((await response.json()).error).toMatch(/不在允许的工作区内/);
  });
});