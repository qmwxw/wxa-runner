/**
 * 单个项目的开发服务器 worker。
 *
 * 由 ProjectRuntime 用 child_process.fork 启动，一个项目一个进程：
 * 编译/运行崩溃不会影响管理后台和其他项目，父进程可以干净地停掉和回收端口。
 */

import fs from 'fs';
import { DevServer } from '@open-wxa/wxa-runner-core';
import { findDevice } from '../shared/devices';
import type { ProjectWorkerConfig, WorkerMessage } from '../shared/types';

function send(message: WorkerMessage): void {
  if (typeof process.send === 'function') process.send(message);
}

function configFromArgv(): ProjectWorkerConfig {
  const index = process.argv.indexOf('--config');
  if (index < 0 || !process.argv[index + 1]) throw new Error('缺少 --config');
  return JSON.parse(Buffer.from(process.argv[index + 1], 'base64').toString('utf8')) as ProjectWorkerConfig;
}

async function main(): Promise<void> {
  const config = configFromArgv();
  for (const [key, value] of Object.entries(config.env || {})) process.env[key] = value;

  const { id: _deviceId, name: _deviceName, ...device } = findDevice(config.device);
  void _deviceId; void _deviceName;
  const tls = process.env.WXA_TLS_CERT_FILE && process.env.WXA_TLS_KEY_FILE
    ? { cert: fs.readFileSync(process.env.WXA_TLS_CERT_FILE), key: fs.readFileSync(process.env.WXA_TLS_KEY_FILE) }
    : undefined;
  const server = new DevServer({
    projectPath: config.projectRoot,
    port: config.port,
    host: config.host,
    watch: true,
    forwardConsole: 'all',
    device,
    baseLibVersion: config.baseLibVersion,
    baseLibCacheDir: config.baseLibCacheDir,
    setup: config.setupFile || undefined,
    tls,
    logger: {
      log: message => send({ type: 'log', level: 'log', source: 'server', message: String(message) }),
      warn: message => send({ type: 'log', level: 'warn', source: 'server', message: String(message) }),
      error: message => send({ type: 'log', level: 'error', source: 'server', message: String(message) })
    },
    events: {
      onBuild: event => send({
        type: 'build',
        result: {
          ok: event.ok,
          pages: event.pages,
          components: event.components,
          durationMs: event.durationMs,
          error: event.error,
          initial: event.initial,
          at: new Date().toISOString()
        }
      }),
      onConsole: report => send({ type: 'console', level: report.level, text: report.text })
    }
  });

  let stopping = false;
  const stop = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    try {
      await server.close();
    } catch (error) {
      send({ type: 'log', level: 'warn', source: 'worker', message: `关闭项目失败：${(error as Error).message}` });
    }
    process.exit(code);
  };

  process.on('message', (message: any) => {
    if (message?.type === 'stop') void stop(0);
    if (message?.type === 'ping') send({ type: 'pong' });
  });
  process.on('disconnect', () => void stop(0));
  process.on('SIGTERM', () => void stop(0));
  process.on('SIGINT', () => void stop(0));
  process.on('uncaughtException', error => {
    send({ type: 'error', message: `项目进程异常：${error.stack || error.message}`, fatal: true });
    void stop(1);
  });
  process.on('unhandledRejection', error => {
    send({ type: 'error', message: `项目进程未处理的 Promise：${(error as Error)?.stack || String(error)}`, fatal: true });
    void stop(1);
  });

  try {
    const url = await server.start();
    const port = Number(new URL(url).port);
    send({ type: 'ready', url, port, baseLibVersion: server.baseLib.version, pid: process.pid });
  } catch (error) {
    send({ type: 'error', message: `项目启动失败：${(error as Error).message}`, fatal: true });
    process.exit(1);
  }
}

main().catch(error => {
  send({ type: 'error', message: `项目 worker 失败：${(error as Error).message}`, fatal: true });
  process.exit(1);
});