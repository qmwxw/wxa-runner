import os from 'os';
import path from 'path';
import type { DevServerOptions } from '@open-wxa/wxa-runner-core';

/** 连接已有的浏览器（browser-hub 等）时，开发服务器要让远程浏览器访问得到 */
const CDP_URL = process.env.WXA_CDP_URL || '';

/** fixture 里的小程序地址：连远程浏览器时换成它访问得到的本机地址 */
export function fixtureBaseUrl(serverUrl: string): string {
  if (!CDP_URL) return serverUrl;
  const url = new URL(serverUrl);
  url.hostname = process.env.WXA_CDP_HOST || localIPv4();
  return url.origin;
}

function localIPv4(): string {
  const address = Object.values(os.networkInterfaces())
    .flat()
    .find(net => net && net.family === 'IPv4' && !net.internal)?.address;
  if (!address) throw new Error('连远程浏览器时找不到本机 IPv4 地址，请设置 WXA_CDP_HOST');
  return address;
}

/** 开发服务器的其余参数，如 baseLibVersion、device、setup */
export type WxaServerOptions = Omit<DevServerOptions, 'projectPath' | 'port' | 'host' | 'watch' | 'runtimeDir' | 'logger'>;

/**
 * fixture 启动开发服务器的参数。路径都相对 Playwright 配置文件所在目录，
 * 与运行命令的目录无关：npx playwright test -c e2e 和在 e2e 目录里运行，结果一样
 */
export function devServerOptions(configDir: string, project: string, options: WxaServerOptions): DevServerOptions {
  const resolve = (file: string) => path.resolve(configDir, file);
  return {
    ...options,
    projectPath: resolve(project),
    setup: typeof options.setup === 'string' ? resolve(options.setup) : options.setup,
    baseLibCacheDir: options.baseLibCacheDir && resolve(options.baseLibCacheDir),
    port: 0,
    watch: false,
    ...(CDP_URL ? { host: '0.0.0.0' } : {}),
    // 编译完成之类的日志每个 worker 都打一遍，只留警告和错误
    logger: { log: () => undefined, warn: console.warn, error: console.error }
  };
}
