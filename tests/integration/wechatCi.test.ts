import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { ProjectManager } from '../../packages/console/src/projects/ProjectManager';
import { BrowserHub } from '../../packages/console/src/browser/BrowserHub';
import { WechatCi } from '../../packages/console/src/wechat/WechatCi';
import { createProject, hasToolchain, REPO_ROOT } from '../helpers';

const workerPath = path.join(REPO_ROOT, 'packages/console/dist/project-worker.js');
const ready = hasToolchain() && fs.existsSync(workerPath);

describe.skipIf(!ready)('微信官方 CI 封装（dry-run）', () => {
  const temps: string[] = [];

  afterAll(() => {
    for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup() {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'wxa-wechat-ws-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wxa-wechat-data-'));
    temps.push(workspace, dataDir);
    const project = createProject({
      'project.config.json': { appid: 'wx1234567890abcdef', projectname: '微信 CI 测试', miniprogramRoot: 'miniprogram/' },
      'miniprogram/app.json': { pages: ['pages/index/index'] },
      'miniprogram/app.js': 'App({});',
      'miniprogram/pages/index/index.json': {},
      'miniprogram/pages/index/index.wxml': '<view>CI</view>',
      'miniprogram/pages/index/index.js': 'Page({});',
      'miniprogram/pages/index/index.wxss': ''
    });
    fs.cpSync(project, path.join(workspace, 'demo'), { recursive: true });
    const manager = new ProjectManager({
      workspaceRoots: [workspace],
      dataDir,
      baseLibCacheDir: path.join(dataDir, 'baselib'),
      workerPath,
      browser: new BrowserHub(),
      portRange: { start: 46400, end: 46500 },
      adminPort: 46400
    });
    const added = manager.add(path.join(workspace, 'demo'));
    return { manager, wechat: new WechatCi(manager, dataDir, { env: {} }), projectId: added.id, dataDir };
  }

  it('默认 dry-run：生成二维码、校验上传，不调用微信服务器', async () => {
    const { manager, wechat, projectId, dataDir } = setup();
    try {
      const status = await wechat.status(projectId);
      expect(status.appid).toBe('wx1234567890abcdef');
      expect(status.keyConfigured).toBe(false);
      expect(status.projectValid).toBe(true);

      const preview = await wechat.preview(projectId, { desc: 'dry-run' });
      expect(preview.dryRun).toBe(true);
      expect(String(preview.qrcodeDataUrl)).toMatch(/^data:image\/png;base64,/);

      const upload = await wechat.upload(projectId, { version: '0.1.0-test', desc: 'dry-run' });
      expect(upload.dryRun).toBe(true);
      expect(upload.uploaded).toBe(false);

      const history = await wechat.history(projectId);
      expect(history.length).toBeGreaterThanOrEqual(2);
      expect(history.every(item => item.mode === 'dry-run')).toBe(true);
      expect(fs.readdirSync(path.join(dataDir, 'wechat', 'keys'))).toEqual([]);
    } finally {
      await manager.shutdown();
    }
  });

  it('真实调用被开关和私钥拦住', async () => {
    const { manager, wechat, projectId } = setup();
    try {
      await expect(wechat.preview(projectId, { real: true, confirm: true })).rejects.toThrow(/WXA_WECHAT_CI_ENABLE/);
      await expect(wechat.upload(projectId, { version: '1.0.0', desc: 'real', real: true, confirm: true })).rejects.toThrow(/WXA_WECHAT_CI_ENABLE/);
    } finally {
      await manager.shutdown();
    }
  });
});