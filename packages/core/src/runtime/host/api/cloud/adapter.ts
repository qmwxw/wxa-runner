import type { CloudConfig, CloudContext, CloudFunctionHandler, CloudUser, SetupEnv } from '../../../../setup';
import { CloudDatabase, CloudError } from './database';
import { CloudFileStore } from './storage';

type CallbackOptions<T> = {
  success?: (result: T) => void;
  fail?: (error: CloudError) => void;
  complete?: (result: T | CloudError) => void;
};

interface FunctionOptions extends CallbackOptions<any> {
  name: string;
  data?: unknown;
  config?: { env?: string };
}

interface InitOptions {
  env?: string;
  traceUser?: boolean;
  [key: string]: unknown;
}

const DEFAULT_ALLOWED = /^(local|dev|test)(-|$)/i;

/**
 * wx.cloud 的本地测试适配。默认 mock 模式，函数、数据库、云存储全部在浏览器内存里；
 * gateway 模式只把 callFunction 发到显式配置的本地网关；两者都不会请求微信云。
 */
export class CloudAdapter {
  readonly mode: 'mock' | 'gateway';
  readonly envName: string;
  readonly user: CloudUser;
  private readonly collections = new Map<string, any>();
  private readonly databaseApi: CloudDatabase;
  private readonly files: CloudFileStore;
  private readonly functions: Record<string, CloudFunctionHandler>;
  private readonly gateway: { url: string; token?: string; timeoutMs: number } | null;
  private readonly allowedEnvs: string[];
  private readonly productionGuard: boolean;
  private warned = false;
  private currentEnv: string;

  constructor(private readonly config: CloudConfig, env: SetupEnv = {}) {
    const mode = (env.WXA_CLOUD_MODE as CloudConfig['mode']) || config.mode || 'mock';
    if (mode === 'disabled') throw new Error('cloud 已禁用');
    this.mode = mode === 'gateway' ? 'gateway' : 'mock';
    this.envName = env.WXA_CLOUD_ENV || config.env || 'local-test';
    this.currentEnv = this.envName;
    this.user = {
      openid: `mock-openid-${hash(this.envName)}`,
      appid: config.user?.appid || 'wxmockappid000000',
      unionid: config.user?.unionid,
      nickName: '本地测试用户',
      ...config.user
    };
    this.functions = config.functions || {};
    this.allowedEnvs = config.allowedEnvs || [];
    this.productionGuard = config.productionGuard !== false;
    const gatewayUrl = env.WXA_CLOUD_GATEWAY_URL || config.gateway?.url;
    this.gateway = gatewayUrl
      ? {
          url: gatewayUrl.replace(/\/+$/, ''),
          token: env.WXA_CLOUD_GATEWAY_TOKEN || config.gateway?.token,
          timeoutMs: config.gateway?.timeoutMs || 15000
        }
      : null;
    if (this.mode === 'gateway' && !this.gateway) throw new Error('cloud.mode=gateway 需要配置 cloud.gateway.url');
    this.databaseApi = new CloudDatabase(this.collections);
    for (const [name, docs] of Object.entries(config.data || {}) as Array<[string, Array<Record<string, unknown>>]>) {
      const state = this.collections.get(name) || { docs: new Map(), watchers: new Set() };
      for (const doc of docs) {
        const value = clone(doc);
        const id = typeof value._id === 'string' && value._id ? value._id : makeId();
        state.docs.set(id, { ...value, _id: id });
      }
      this.collections.set(name, state);
    }
    this.files = new CloudFileStore(this.envName);
    this.files.seed(config.files || {});
  }

  init(options: InitOptions = {}): void {
    const env = options?.env || this.envName;
    this.assertEnv(env);
    this.currentEnv = env;
    if (!this.warned) {
      this.warned = true;
      console.info(
        `[wxa-runner] 云开发使用本地${this.mode === 'gateway' ? '网关' : ' mock '}环境 ${env}，` +
        '不会连接真实 CloudBase；数据库、云存储数据都在内存里，刷新后重置'
      );
    }
  }

  callFunction(options: FunctionOptions): Promise<any> {
    return finish(this.callFunctionInternal(options), options, 'cloud.callFunction');
  }

  database(options: { env?: string } = {}): any {
    const env = options?.env || this.currentEnv;
    this.assertEnv(env);
    const db = this.databaseApi;
    return Object.assign(Object.create(db), {
      collection: (name: string) => db.collection(name),
      command: db.commandApi,
      serverDate: () => db.serverDate(),
      RegExp: (options: { regexp: string; options?: string }) => db.commandApi.regex(options.regexp, options.options)
    });
  }

  uploadFile(options: { cloudPath: string; filePath: string } & CallbackOptions<any>): Promise<any> {
    this.assertEnv(this.currentEnv);
    return this.files.upload(options);
  }

  downloadFile(options: { fileID: string } & CallbackOptions<any>): Promise<any> {
    this.assertEnv(this.currentEnv);
    return this.files.download(options);
  }

  getTempFileURL(options: { fileList: string[] } & CallbackOptions<any>): Promise<any> {
    this.assertEnv(this.currentEnv);
    return this.files.getTempFileURL(options);
  }

  deleteFile(options: { fileList: string[] } & CallbackOptions<any>): Promise<any> {
    this.assertEnv(this.currentEnv);
    return this.files.deleteFile(options);
  }

  /** 跨账号场景的 new wx.cloud.Cloud()，只支持切换 env */
  scoped(options: { resourceEnv?: string; resourceAppid?: string }): any {
    return {
      callFunction: (opts: FunctionOptions) => this.callFunction({ ...opts, config: { env: options.resourceEnv, ...opts.config } }),
      database: (opts: { env?: string } = {}) => this.database({ env: options.resourceEnv || opts.env }),
      uploadFile: (opts: any) => this.uploadFile(opts),
      downloadFile: (opts: any) => this.downloadFile(opts),
      getTempFileURL: (opts: any) => this.getTempFileURL(opts),
      deleteFile: (opts: any) => this.deleteFile(opts),
      init: () => this.init({ env: options.resourceEnv })
    };
  }

  private async callFunctionInternal(options: FunctionOptions): Promise<any> {
    const name = options?.name;
    if (!name || typeof name !== 'string') throw new CloudError('callFunction 需要 name');
    const env = options.config?.env || this.currentEnv;
    this.assertEnv(env);
    const context: CloudContext = {
      env,
      openid: String(this.user.openid || ''),
      appid: String(this.user.appid || ''),
      unionid: typeof this.user.unionid === 'string' ? this.user.unionid : undefined,
      source: this.mode,
      user: { ...this.user }
    };
    const handler = this.functions[name];
    let result: unknown;
    if (handler !== undefined) {
      result = typeof handler === 'function' ? await handler(clone(options.data), context) : clone(handler);
    } else if (this.mode === 'gateway') {
      result = await this.gatewayCall(name, options.data, context);
    } else {
      throw new CloudError(
        `云函数 ${name} 没有配置 mock。请在 wxa.setup 的 cloud.functions 里添加它，` +
        '或配置 cloud.gateway 使用本地云函数网关；wxa-runner 不会伪造真实云函数执行成功'
      );
    }
    return { result: clone(result), requestID: makeId(), errMsg: 'cloud.callFunction:ok' };
  }

  private async gatewayCall(name: string, data: unknown, context: CloudContext): Promise<unknown> {
    if (!this.gateway) throw new CloudError('没有配置本地云函数网关');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.gateway.timeoutMs);
    try {
      const response = await fetch(`${this.gateway.url}/callFunction`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.gateway.token ? { authorization: `Bearer ${this.gateway.token}` } : {})
        },
        body: JSON.stringify({ name, data, context }),
        signal: controller.signal
      });
      const text = await response.text();
      let payload: any = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        throw new CloudError(`云函数网关返回的不是 JSON（HTTP ${response.status}）`);
      }
      if (!response.ok || payload?.error) {
        throw new CloudError(`云函数网关调用失败（HTTP ${response.status}）：${payload?.error || text.slice(0, 200)}`);
      }
      return payload?.result;
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw new CloudError(`云函数网关超时（${this.gateway.timeoutMs}ms）`);
      if (error instanceof CloudError) throw error;
      throw new CloudError(`云函数网关请求失败：${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private assertEnv(env: string): void {
    if (!this.productionGuard) return;
    if (this.mode === 'mock') {
      // mock 不联网，允许任意 env，但看起来像生产环境时提醒一次
      if (looksProduction(env) && !this.warned) {
        this.warned = true;
        console.warn(`[wxa-runner] wx.cloud.init 的 env ${env} 看起来是真实环境，但当前是本地 mock，不会连接它`);
      }
      return;
    }
    const allowed = this.allowedEnvs.length ? this.allowedEnvs : [];
    if (!allowed.includes(env) && !DEFAULT_ALLOWED.test(env)) {
      throw new CloudError(
        `拒绝在 env ${env} 上执行云函数：看起来不是测试环境。` +
        '请在 cloud.allowedEnvs 里显式允许它，或设置 productionGuard: false（不推荐）'
      );
    }
  }
}

/** 把本地适配装到 wx.cloud 上；不配置 cloud 时不调用，保持原来的不支持行为 */
export function installCloudApi(wx: any, adapter: CloudAdapter | null): void {
  if (!adapter) return;
  let cloud = wx.cloud;
  if (!cloud || typeof cloud !== 'object') {
    try {
      Object.defineProperty(wx, 'cloud', { configurable: true, enumerable: true, writable: true, value: {} });
    } catch {
      // 基础库把 cloud 定义成不可写时只能尽力而为
    }
    cloud = wx.cloud;
  }
  if (!cloud || typeof cloud !== 'object') {
    console.warn('[wxa-runner] 无法挂载云开发本地适配：wx.cloud 不可写');
    return;
  }
  if (cloud.__wxaCloudAdapter === adapter) return;
  const bind = (name: string, fn: (...args: any[]) => any) => {
    try {
      cloud[name] = fn;
    } catch {
      // 属性只读时跳过
    }
  };
  bind('init', (options: InitOptions) => adapter.init(options));
  bind('callFunction', (options: FunctionOptions) => adapter.callFunction(options));
  bind('database', (options: { env?: string }) => adapter.database(options));
  bind('uploadFile', (options: any) => adapter.uploadFile(options));
  bind('downloadFile', (options: any) => adapter.downloadFile(options));
  bind('getTempFileURL', (options: any) => adapter.getTempFileURL(options));
  bind('deleteFile', (options: any) => adapter.deleteFile(options));
  bind('Cloud', function Cloud(this: unknown, options: any) {
    return adapter.scoped(options || {});
  });
  try {
    Object.defineProperty(cloud, '__wxaCloudAdapter', { value: adapter, enumerable: false, configurable: true });
  } catch {
    // ignore
  }
}

function finish<T>(promise: Promise<T>, options: CallbackOptions<T> | undefined, api: string): Promise<T> {
  const result = promise.catch(error => {
    throw error instanceof CloudError ? error : new CloudError(`${api}:fail ${(error as Error).message}`);
  });
  if (options?.success || options?.fail || options?.complete) {
    result.catch(() => undefined);
    result.then(
      value => {
        options.success?.(value);
        options.complete?.(value);
      },
      error => {
        options.fail?.(error);
        options.complete?.(error);
      }
    );
  }
  return result;
}

function looksProduction(env: string): boolean {
  return /^cloud\d*-/i.test(env) || /^prod/i.test(env);
}

function hash(value: string): string {
  let result = 0;
  for (let i = 0; i < value.length; i++) result = (Math.imul(31, result) + value.charCodeAt(i)) | 0;
  return Math.abs(result).toString(36);
}

function clone<T>(value: T): T {
  if (value === undefined) return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // ignore
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function makeId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}