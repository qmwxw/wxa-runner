import fs from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';
import { createApp } from './server/app';
import { ProjectManager } from './projects/ProjectManager';
import { BrowserHub } from './browser/BrowserHub';
import { workspaceRoots } from './workspace/PathGuard';
import { ScenarioRunner } from './testing/ScenarioRunner';
import { CiSyncService } from './wechat/CiSyncService';
import { WechatCi } from './wechat/WechatCi';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

/** 项目端口范围；与 Docker 发布的预览端口段保持一致，可用环境变量覆盖 */
function portRange(): { start: number; end: number } {
  const raw = process.env.WXA_CONSOLE_PORT_RANGE || process.env.WXA_CONSOLE_PREVIEW_PORTS || '';
  const match = raw.match(/^(\d+)\s*[-:]\s*(\d+)$/);
  if (match) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (start > 0 && end >= start) return { start, end };
  }
  return { start: 3400, end: 3419 };
}

function defaults(): { host: string; port: number; dataDir: string; workspace: string[] } {
  const host = arg('host') || process.env.WXA_CONSOLE_HOST || '0.0.0.0';
  const port = Number(arg('port') || process.env.WXA_CONSOLE_PORT || 3300);
  const dataDir = path.resolve(arg('data') || process.env.WXA_CONSOLE_DATA_DIR || (fs.existsSync('/data') ? '/data' : path.join(process.cwd(), '.wxa-console')));
  const explicitWorkspace = arg('workspace') || process.env.WXA_CONSOLE_WORKSPACE;
  const workspace = explicitWorkspace
    ? explicitWorkspace.split(path.delimiter).filter(Boolean)
    : fs.existsSync('/workspace')
      ? workspaceRoots()
      : [process.cwd()];
  return { host, port, dataDir, workspace: workspace.length ? workspace : [process.cwd()] };
}

async function main(): Promise<void> {
  const options = defaults();
  fs.mkdirSync(options.dataDir, { recursive: true });
  const baseLibCacheDir = path.resolve(process.env.WXA_CONSOLE_BASELIB_CACHE || path.join(options.dataDir, 'cache', 'baselib'));
  fs.mkdirSync(baseLibCacheDir, { recursive: true });

  const browser = new BrowserHub();
  const projectPorts = portRange();
  const manager = new ProjectManager({
    workspaceRoots: options.workspace,
    dataDir: options.dataDir,
    baseLibCacheDir,
    workerPath: path.join(__dirname, 'project-worker.js'),
    browser,
    adminPort: options.port,
    portRange: projectPorts,
    env: Object.fromEntries(Object.entries(process.env).filter(([key, value]) => key.startsWith('WXA_') && value !== undefined)) as Record<string, string>
  });
  const scenarioDir = path.resolve(process.env.WXA_CONSOLE_SCENARIO_DIR || path.join(__dirname, '../../..', 'tests/regression'));
  const runner = new ScenarioRunner(manager, browser, options.dataDir, scenarioDir);
  const ciSync = new CiSyncService({ manager, dataDir: options.dataDir });
  const wechat = new WechatCi(manager, options.dataDir, { approvals: ciSync });
  const app = createApp({ manager, webDir: path.join(__dirname, 'web'), runner, wechat, ciSync });
  const tls = process.env.WXA_TLS_CERT_FILE && process.env.WXA_TLS_KEY_FILE
    ? { cert: fs.readFileSync(process.env.WXA_TLS_CERT_FILE), key: fs.readFileSync(process.env.WXA_TLS_KEY_FILE) }
    : null;
  const server = tls ? https.createServer(tls, app) : http.createServer(app);
  const protocol = tls ? 'https' : 'http';

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => resolve());
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : options.port;
  console.log('');
  console.log('  miniprogram-preview 已启动');
  console.log(`  地址      ${protocol}://${options.host === '0.0.0.0' ? 'localhost' : options.host}:${actualPort}/`);
  console.log(`  工作区    ${manager.guard.allowedRoots.join(', ')}`);
  console.log(`  数据目录  ${options.dataDir}`);
  console.log(`  基础库    ${baseLibCacheDir}`);
  console.log(`  端口范围  ${projectPorts.start}-${projectPorts.end}`);
  console.log(`  浏览器    ${(await browser.health()).endpoint || '未连接'}（按需连接，不会关闭公共浏览器）`);
  console.log('  访问控制  内网免登录（请勿暴露到公网）');
  console.log('');

  await manager.initialize();
  ciSync.start();

  let closing = false;
  const shutdown = async (code = 0) => {
    if (closing) return;
    closing = true;
    console.log('[wxa-console] 正在停止项目和浏览器会话…');
    ciSync.stop();
    await manager.shutdown().catch(error => console.error('[wxa-console] 清理失败', error));
    server.close();
    process.exit(code);
  };
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
  process.on('uncaughtException', error => {
    console.error('[wxa-console] 未捕获异常', error);
    void shutdown(1);
  });
  process.on('unhandledRejection', error => {
    console.error('[wxa-console] 未处理的 Promise', error);
  });
}

main().catch(error => {
  console.error('[wxa-console] 启动失败：', error);
  process.exit(1);
});