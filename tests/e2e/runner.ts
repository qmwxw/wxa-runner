/**
 * e2e 公共部分：用临时小程序或 examples 下的示例启动 DevServer，在 Chrome 里打开
 *
 * 需要本机安装微信开发者工具，以及 Chrome（或通过 WXA_CHROME 指定浏览器路径）。
 * 容器里不装浏览器时，用 WXA_CDP_URL 连接已有的 Chrome。地址要写 IP：Chromium 不接受域名 Host，
 * 如 WXA_CDP_URL=http://192.168.48.2:9222。
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { Browser, BrowserContext, BrowserContextOptions, chromium, Frame, LaunchOptions, Page } from 'playwright';
import { expect } from 'vitest';
import { listBaseLibs } from '../../packages/extractor/src/baselib';
import { withEagerSourcePositions } from '../../packages/playwright/src/launchOptions';
import { DevServer, DevServerOptions } from '../../packages/core/src/server/DevServer';
import { createProject, hasToolchain, REPO_ROOT } from '../helpers';

const RUNTIME_DIR = path.join(REPO_ROOT, 'packages/core/dist/runtime');
/** Chrome 的默认安装位置：macOS，Windows 的全局安装和用户级安装 */
const DEFAULT_CHROMES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
    .filter(dir => dir)
    .map(dir => path.join(dir!, 'Google/Chrome/Application/chrome.exe'))
];
export const CHROME = process.env.WXA_CHROME || DEFAULT_CHROMES.find(file => fs.existsSync(file)) || DEFAULT_CHROMES[0];

/** 已有的远程 Chrome（CDP），设置后不启动本机 Chrome；容器里不装浏览器时用 */
export const CDP_URL = process.env.WXA_CDP_URL || '';
/** 远程 Chrome 访问开发服务器用的本机地址。默认从网卡里取，容器里网络多时用 WXA_CDP_HOST 指定 */
const CDP_HOST = process.env.WXA_CDP_HOST || '';

export const e2eReady = hasToolchain() && fs.existsSync(path.join(RUNTIME_DIR, 'host.js')) && (!!CDP_URL || fs.existsSync(CHROME));

// README 列出的已验证版本。基础库内部调用哪些原生接口因版本而异，本机有哪个就测哪个（CI 上只有内置的 3.7.0）
export const VERIFIED_BASELIBS = ['2.32.3', '3.3.4', '3.5.8', '3.7.0'];
export const installedBaseLibs = e2eReady ? new Set(listBaseLibs().map(lib => lib.version)) : new Set<string>();

/**
 * e2e 用 chromium.launch 启动 Chrome 时都要带上这些选项
 *
 * macOS 上关掉了 App Nap：没有窗口的 Chrome 偶尔会在申请 App Nap 断言时一直等系统服务 RunningBoard，主线程卡住后
 * launch、newContext、newPage 都不再返回，多个 Chrome 同时运行时更容易遇到（#37）。
 * launchPersistentContext 不能用：它在命令行末尾加了 about:blank，再加上关 App Nap 的参数，headless 模式会拒绝启动。
 * 和 Playwright fixture 一样让 V8 编译时就记下源码位置，见 withEagerSourcePositions
 */
export const chromeLaunchOptions: LaunchOptions = {
  ...(process.platform === 'darwin'
    ? { executablePath: path.join(__dirname, 'chrome-no-app-nap.sh'), env: { ...process.env, WXA_CHROME_BINARY: CHROME } }
    : { executablePath: CHROME }),
  args: withEagerSourcePositions()
};

/**
 * 启动 e2e 用的浏览器。设置了 WXA_CDP_URL 时连接已有的 Chrome（浏览器可以跑在别的容器里），
 * 这时启动参数不起作用：远程 Chrome 已经启动了，连上去只能新建上下文。
 */
export async function launchBrowser(options: { args?: string[]; ignoreDefaultArgs?: string[] } = {}): Promise<Browser> {
  if (CDP_URL) return chromium.connectOverCDP(CDP_URL);
  return chromium.launch({
    ...chromeLaunchOptions,
    args: withEagerSourcePositions(options.args),
    ...(options.ignoreDefaultArgs ? { ignoreDefaultArgs: options.ignoreDefaultArgs } : {})
  });
}

/**
 * 连远程 Chrome 时新建上下文用的窗口大小。远程浏览器的窗口可能很小，手机模拟器会缩放到放得下，
 * 尺寸相关的断言就按缩放后的结果失败；固定成和本机 headless 相近的大小
 */
const CDP_VIEWPORT = { width: 1280, height: 1000 };

export function newBrowserContext(browser: Browser, options: BrowserContextOptions = {}): Promise<BrowserContext> {
  return browser.newContext(CDP_URL ? { viewport: CDP_VIEWPORT, ...options } : options);
}

export function newBrowserPage(browser: Browser, options: BrowserContextOptions = {}): Promise<Page> {
  return browser.newPage(CDP_URL ? { viewport: CDP_VIEWPORT, ...options } : options);
}

/** 连远程 Chrome 时开发服务器要监听所有地址，并换成远程浏览器访问得到的本机地址 */
export function browserServerOptions(): { host?: string } {
  return CDP_URL ? { host: '0.0.0.0' } : {};
}

/** 把开发服务器给出的本机地址换成远程 Chrome 能访问的地址；本机 Chrome 时原样返回 */
export function browserBase(serverUrl: string): string {
  if (!CDP_URL) return serverUrl;
  const url = new URL(serverUrl);
  url.hostname = remoteBrowserHost();
  return url.origin;
}

/** 远程 Chrome 访问本机用的地址：WXA_CDP_HOST 或第一块网卡的 IPv4 */
export function remoteBrowserHost(): string {
  return CDP_HOST || localIPv4();
}

function localIPv4(): string {
  const address = Object.values(os.networkInterfaces())
    .flat()
    .find(net => net && net.family === 'IPv4' && !net.internal)?.address;
  if (!address) throw new Error('连远程 Chrome 时找不到本机 IPv4 地址，请设置 WXA_CDP_HOST');
  return address;
}

export interface RunnerOptions {
  chromeArgs?: string[];
  /** 授予页面的浏览器权限，如 camera */
  permissions?: string[];
  /** 不指定时用最新的兼容版本 */
  baseLibVersion?: string;
  /** 基础库解包目录，默认 ~/.wxa-runner/baselib；模拟的基础库要放到临时目录，免得污染真实缓存 */
  baseLibCacheDir?: string;
  /** 开启 --devtools-login；不想依赖本机登录态时用 page.route 拦截 /__wxa__/api/* */
  devtoolsLogin?: boolean;
  forwardConsole?: DevServerOptions['forwardConsole'];
  pageTransition?: boolean;
  /** 开发服务器的终端输出，默认丢弃 */
  logger?: DevServerOptions['logger'];
  /** 开发工具用的扩展点 */
  extensions?: Pick<DevServerOptions, 'webviewScripts' | 'middlewares' | 'wxmlTransform'>;
  /** web-view 的网页在新窗口打开 */
  webViewWindow?: boolean;
}

export interface Runner {
  base: string;
  page: Page;
  /** 打开宿主地址（如 /?path=pages/a/a），等小程序启动后返回当前页的渲染层 */
  open(url: string): Promise<Frame>;
  close(): Promise<void>;
}

/** project 传文件内容时在临时目录生成项目；传路径时直接运行已有的项目（如 examples 下的示例） */
export async function startRunner(project: Record<string, string | object> | string, options: RunnerOptions = {}): Promise<Runner> {
  const server = new DevServer({
    projectPath: typeof project === 'string' ? project : createProject({
      'project.config.json': { appid: 'wxtest0000000000', compileType: 'miniprogram' },
      'app.js': 'App({});',
      ...project
    }),
    port: 0,
    watch: false,
    ...browserServerOptions(),
    baseLibVersion: options.baseLibVersion,
    baseLibCacheDir: options.baseLibCacheDir,
    devtoolsLogin: options.devtoolsLogin,
    forwardConsole: options.forwardConsole,
    pageTransition: options.pageTransition,
    webViewWindow: options.webViewWindow,
    runtimeDir: RUNTIME_DIR,
    logger: options.logger ?? { log: () => undefined, warn: () => undefined, error: () => undefined },
    ...options.extensions
  });
  const base = browserBase(await server.start());
  const browser = await launchBrowser({ args: options.chromeArgs });
  const context = await newBrowserContext(browser, { permissions: options.permissions });
  const page = await context.newPage();

  return {
    base,
    page,
    async open(url) {
      await page.goto(base + url);
      await page.waitForFunction(() => window.__wxa_test_api__);
      await page.evaluate(() => window.__wxa_test_api__.ready);
      const { frameName } = (await page.evaluate(() => window.__wxa_test_api__.currentPage()))!;
      return page.frame({ name: frameName })!;
    },
    async close() {
      await browser.close();
      await server.close();
    }
  };
}

/** 等元素文本变成期望值；超时后用实际文本断言，失败信息里能看到页面停在了哪一步 */
export async function expectText(frame: Frame, selector: string, expected: string | RegExp, timeout = 5000) {
  const pattern = typeof expected === 'string' ? { source: expected, exact: true } : { source: expected.source, exact: false };
  await frame.waitForFunction(
    ([s, p]) => {
      const text = document.querySelector(s)?.textContent ?? '';
      return p.exact ? text === p.source : new RegExp(p.source).test(text);
    },
    [selector, pattern] as const,
    { timeout }
  ).catch(() => undefined);
  const actual = await frame.textContent(selector);
  if (typeof expected === 'string') expect(actual).toBe(expected);
  else expect(actual).toMatch(expected);
}
