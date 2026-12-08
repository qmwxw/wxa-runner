import dns from 'dns/promises';
import os from 'os';
import { chromium, Browser, BrowserContext, Frame, Locator, Page } from 'playwright';
import type { DebugState, LogEntry, NetworkRecord } from '../shared/types';
import { now } from '../shared/types';

/**
 * 复用 browser-hub 里的公共 Chromium。只连接一次，按任务新建/关闭独立的 browser context；
 * 永远不会关闭浏览器本身，也不会碰其他智能体已经打开的标签页。
 */
export class BrowserHub {
  private browser: Browser | null = null;
  private connecting: Promise<Browser> | null = null;
  private endpoint: string | null = null;
  private endpointAt = 0;
  private browserIp = '';
  private healthCache: { at: number; value: { ok: boolean; endpoint: string | null; browser?: string; error?: string } } | null = null;
  private readonly sessions = new Map<string, DebugSession>();

  async endpointUrl(force = false): Promise<string> {
    if (!force && this.endpoint && Date.now() - this.endpointAt < 30000) return this.endpoint;
    const raw = process.env.WXA_CDP_URL
      || `http://${process.env.WXA_BROWSER_HUB_HOST || process.env.BROWSER_USE_CDP_HOST || 'browser-hub'}:${process.env.WXA_BROWSER_HUB_PORT || process.env.BROWSER_USE_CDP_PORT_START || '9222'}`;
    const url = new URL(raw);
    if (!isIp(url.hostname)) {
      const result = await dns.lookup(url.hostname);
      url.hostname = result.address;
    }
    this.browserIp = url.hostname;
    this.endpoint = url.origin;
    this.endpointAt = Date.now();
    return this.endpoint;
  }

  /** 远程浏览器访问本机用的地址；Docker 里用 WXA_CDP_HOST，或取第一块非回环网卡的 IPv4 */
  publicHost(): string {
    if (process.env.WXA_CDP_HOST) return process.env.WXA_CDP_HOST;
    const interfaces = Object.values(os.networkInterfaces()).flat().filter((net): net is NonNullable<typeof net> => !!net && net.family === 'IPv4' && !net.internal);
    // 优先选和 browser-hub 同一 /24 的网卡，避免多网络时选到浏览器访问不到的地址
    if (this.browserIp) {
      const prefix = this.browserIp.split('.').slice(0, 3).join('.') + '.';
      const sameNetwork = interfaces.find(net => net.address.startsWith(prefix));
      if (sameNetwork) return sameNetwork.address;
    }
    const address = interfaces[0]?.address;
    if (!address) throw new Error('找不到本机 IPv4 地址，请设置 WXA_CDP_HOST');
    return address;
  }

  async health(force = false): Promise<{ ok: boolean; endpoint: string | null; browser?: string; error?: string }> {
    if (!force && this.healthCache && Date.now() - this.healthCache.at < 10000) return this.healthCache.value;
    try {
      const endpoint = await this.endpointUrl(force);
      const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(4000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const version = (await response.json()) as { Browser?: string };
      const value = { ok: true, endpoint, browser: version.Browser };
      this.healthCache = { at: Date.now(), value };
      return value;
    } catch (error) {
      const value = { ok: false, endpoint: this.endpoint, error: (error as Error).message };
      this.healthCache = { at: Date.now(), value };
      return value;
    }
  }

  async ensureBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const endpoint = await this.endpointUrl(true);
      const browser = await chromium.connectOverCDP(endpoint);
      browser.on('disconnected', () => {
        if (this.browser === browser) this.browser = null;
      });
      this.browser = browser;
      return browser;
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /**
   * 远程浏览器访问本机用的地址。若是主机名，先解析成 IPv4：
   * Chromium 的代理绕过规则只针对 IP 字面量，走主机名时会被代理当成外网请求而 502。
   */
  private async reachableHost(): Promise<string> {
    const host = this.publicHost();
    if (isIp(host)) return host;
    try {
      const { address } = await dns.lookup(host);
      return address;
    } catch {
      return host;
    }
  }

  async session(projectId: string, port: number, pagePath?: string): Promise<DebugSession> {
    const existing = this.sessions.get(projectId);
    if (existing) {
      if (pagePath) await existing.navigate(pagePath);
      return existing;
    }
    const browser = await this.ensureBrowser();
    const session = await DebugSession.create(browser, projectId, await this.reachableHost(), port);
    this.sessions.set(projectId, session);
    if (pagePath) await session.navigate(pagePath);
    return session;
  }

  async closeSession(projectId: string): Promise<void> {
    const session = this.sessions.get(projectId);
    if (!session) return;
    this.sessions.delete(projectId);
    await session.close();
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled([...this.sessions.values()].map(session => session.close()));
    this.sessions.clear();
    const browser = this.browser;
    this.browser = null;
    // connectOverCDP 的 close 只断开连接并关闭本进程创建的 context，不会关掉公共浏览器
    await browser?.close().catch(() => undefined);
  }
}

export class DebugSession {
  private readonly consoleLogs: LogEntry[] = [];
  private readonly networkLogs: NetworkRecord[] = [];
  private logId = 0;
  private networkId = 0;

  private constructor(
    readonly projectId: string,
    readonly baseUrl: string,
    private readonly context: BrowserContext,
    private readonly page: Page
  ) {
    page.on('console', message => this.addConsole(message.type(), message.text()));
    page.on('pageerror', error => this.addConsole('error', error.stack || error.message));
    page.on('request', request => {
      const record: NetworkRecord = {
        id: ++this.networkId,
        time: now(),
        method: request.method(),
        url: request.url(),
        resourceType: request.resourceType()
      };
      this.pushNetwork(record);
    });
    page.on('response', response => {
      const record = [...this.networkLogs].reverse().find(item => item.url === response.url() && item.status === undefined);
      if (record) record.status = response.status();
    });
    page.on('requestfailed', request => {
      const record = [...this.networkLogs].reverse().find(item => item.url === request.url() && item.status === undefined);
      if (record) record.failed = request.failure()?.errorText || 'failed';
    });
  }

  static async create(browser: Browser, projectId: string, host: string, port: number): Promise<DebugSession> {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 1000 },
      ignoreHTTPSErrors: true
    });
    const page = await context.newPage();
    const protocol = process.env.WXA_PROJECT_PROTOCOL || (process.env.WXA_TLS_CERT_FILE ? 'https' : 'http');
    const session = new DebugSession(projectId, `${protocol}://${host}:${port}`, context, page);
    await session.navigate('');
    return session;
  }

  async navigate(pagePath = '', query?: Record<string, string>): Promise<void> {
    const params = new URLSearchParams(query || {});
    const path = pagePath.replace(/^\/+/, '').replace(/\.html$/, '');
    if (path) params.set('path', path);
    const url = `${this.baseUrl}/${params.size ? `?${params.toString()}` : ''}`;
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await this.page.waitForFunction(() => (window as any).__wxa_test_api__, undefined, { timeout: 20000 }).catch(() => undefined);
    // ready 在小程序首屏和页面栈恢复完成后 resolve，截图/操作前等它，避免截到空白页
    await this.page.evaluate(() => (window as any).__wxa_test_api__?.ready).catch(() => undefined);
  }

  async screenshot(fullPage = false): Promise<Buffer> {
    return this.page.screenshot({ fullPage, type: 'png' });
  }

  /** 当前小程序渲染层 iframe；页面还没创建时返回 null */
  async currentFrame(): Promise<Frame | null> {
    const info = await this.page.evaluate(() => (window as any).__wxa_test_api__?.currentPage?.()).catch(() => null);
    if (!info?.frameName) return null;
    return this.page.frame({ name: info.frameName });
  }

  private async locator(selector: string, target: 'miniProgram' | 'host' = 'miniProgram'): Promise<Locator> {
    if (target === 'host') return this.page.locator(selector);
    const frame = await this.currentFrame();
    if (!frame) throw new Error('小程序页面还没有创建，先 navigate 到页面');
    return frame.locator(selector);
  }

  async click(selector: string, target: 'miniProgram' | 'host' = 'miniProgram'): Promise<void> {
    await (await this.locator(selector, target)).click({ timeout: 10000 });
  }

  async fill(selector: string, value: string, target: 'miniProgram' | 'host' = 'miniProgram'): Promise<void> {
    await (await this.locator(selector, target)).fill(value, { timeout: 10000 });
  }

  async press(key: string): Promise<void> {
    await this.page.keyboard.press(key);
  }

  async evaluate(script: string, target: 'miniProgram' | 'host' = 'host'): Promise<unknown> {
    if (target === 'host') return this.page.evaluate(script);
    const frame = await this.currentFrame();
    if (!frame) throw new Error('小程序页面还没有创建，先 navigate 到页面');
    return frame.evaluate(script);
  }

  async waitForPage(path: string, timeout = 15000): Promise<void> {
    await this.page.evaluate(({ path, timeout }) => (window as any).__wxa_test_api__.waitForPage(path, { timeout }), { path, timeout });
  }

  async callPageMethod(method: string, args: unknown[] = []): Promise<unknown> {
    return this.page.evaluate(({ method, args }) => (window as any).__wxa_test_api__.callPageMethod(method, ...args), { method, args });
  }

  async waitFor(input: { selector?: string; text?: string; timeout?: number; target?: 'miniProgram' | 'host' }): Promise<void> {
    const timeout = input.timeout || 10000;
    if (input.selector) await (await this.locator(input.selector, input.target)).waitFor({ timeout });
    if (input.text) await this.page.getByText(input.text).first().waitFor({ timeout });
  }

  /** 断言：表达式为真，或元素存在且包含指定文本；失败时抛出可读原因 */
  async assert(input: { selector?: string; text?: string; expression?: string; timeout?: number; target?: 'miniProgram' | 'host' }): Promise<{ passed: true }> {
    const timeout = input.timeout || 10000;
    const target = input.target || 'miniProgram';
    if (input.expression) {
      if (target === 'host') {
        const passed = await this.page.waitForFunction(`Boolean(${input.expression})`, undefined, { timeout }).then(() => true).catch(() => false);
        if (!passed) throw new Error(`断言失败：${input.expression}`);
        return { passed: true };
      }
      // 小程序帧里没有 waitForFunction，按短间隔轮询到超时
      const frame = await this.currentFrame();
      if (!frame) throw new Error('小程序页面还没有创建，先 navigate 到页面');
      const deadline = Date.now() + timeout;
      let value = false;
      while (Date.now() < deadline) {
        value = Boolean(await frame.evaluate(`Boolean(${input.expression})`).catch(() => false));
        if (value) break;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      if (!value) throw new Error(`断言失败：${input.expression}`);
      return { passed: true };
    }
    if (!input.selector) throw new Error('assert 需要 selector 或 expression');
    const locator = (await this.locator(input.selector, target)).first();
    await locator.waitFor({ timeout });
    if (input.text !== undefined) {
      const actual = (await locator.textContent()) || '';
      if (!actual.includes(input.text)) throw new Error(`断言失败：${input.selector} 的文本是 ${JSON.stringify(actual)}，不包含 ${JSON.stringify(input.text)}`);
    }
    return { passed: true };
  }

  async state(limit = 200): Promise<DebugState> {
    const pageInfo = await this.page.evaluate(() => {
      const api = (window as any).__wxa_test_api__;
      if (!api) return null;
      try {
        return { page: api.currentPage?.() || null, data: api.pageData?.(), errors: api.errors?.() || [] };
      } catch {
        return null;
      }
    }).catch(() => null);
    return {
      sessionId: this.projectId,
      projectId: this.projectId,
      url: this.page.url(),
      title: await this.page.title().catch(() => ''),
      pagePath: pageInfo?.page?.path ?? null,
      pageQuery: pageInfo?.page?.query || {},
      pageData: pageInfo?.data,
      errors: pageInfo?.errors,
      console: this.consoleLogs.slice(-limit),
      network: this.networkLogs.slice(-limit)
    };
  }

  /** 最近的 console error / pageerror */
  async consoleErrors(limit = 100): Promise<LogEntry[]> {
    return this.consoleLogs.filter(line => line.level === 'error').slice(-limit);
  }

  /** 请求失败或 4xx/5xx 的记录 */
  async networkFailures(limit = 100): Promise<NetworkRecord[]> {
    return this.networkLogs.filter(record => record.failed || (record.status !== undefined && record.status >= 400)).slice(-limit);
  }

  async close(): Promise<void> {
    await this.context.close().catch(() => undefined);
  }

  private addConsole(type: string, text: string): void {
    const level: LogEntry['level'] = type === 'error' ? 'error' : type === 'warning' ? 'warn' : 'log';
    const entry: LogEntry = { id: ++this.logId, time: now(), level, source: 'browser', message: text };
    this.consoleLogs.push(entry);
    if (this.consoleLogs.length > 500) this.consoleLogs.splice(0, this.consoleLogs.length - 500);
  }

  private pushNetwork(record: NetworkRecord): void {
    this.networkLogs.push(record);
    if (this.networkLogs.length > 500) this.networkLogs.splice(0, this.networkLogs.length - 500);
  }
}

function isIp(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}