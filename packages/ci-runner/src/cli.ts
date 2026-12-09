import { DEFAULT_ARCHIVE_LIMITS } from './archive';
import { AllowlistStore } from './allowlist';
import { assertRuntimeWritable, ensureDirectories, loadConfig } from './config';
import { MiniprogramCiExecutor } from './executor';
import { KeyStore } from './keys';
import { Logger } from './logger';
import { CiService } from './service';
import { createCiServer } from './server';

async function main(): Promise<void> {
  const config = loadConfig();
  ensureDirectories(config);
  assertRuntimeWritable(config);
  const logger = new Logger({ secrets: () => [config.token], keyDirs: [config.keysDir] });
  const allowlist = new AllowlistStore({
    file: config.allowlistFile,
    seed: config.allowedAppids,
    mode: config.allowlistMode,
    allowReal: config.allowReal,
    logger
  });
  const keys = new KeyStore(config.keysDir, allowlist, logger);
  const service = new CiService({
    config,
    keys,
    allowlist,
    executor: new MiniprogramCiExecutor(),
    logger,
    limits: {
      ...DEFAULT_ARCHIVE_LIMITS,
      maxCompressedBytes: config.maxPackageBytes,
      maxUncompressedBytes: config.maxUncompressedBytes,
      maxFiles: config.maxFiles,
      maxFileBytes: config.maxFileBytes
    }
  });
  const runner = createCiServer({ config, service, logger });
  const address = await runner.listen();
  service.start();
  logger.info('wechat-ci-runner 已监听', {
    bind: `${address.host}:${address.port}`,
    tmpDir: config.tmpDir,
    keysDir: config.keysDir,
    allowlistFile: config.allowlistFile,
    allowlistMode: config.allowlistMode,
    allowReal: config.allowReal
  });

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    logger.warn('收到退出信号', { signal });
    await service.stop().catch(() => undefined);
    await runner.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('uncaughtException', error => {
    logger.error('未捕获异常', { error: error.message });
    void shutdown('uncaughtException');
  });
  process.on('unhandledRejection', error => {
    logger.error('未处理的 Promise', { error: error instanceof Error ? error.message : String(error) });
  });
}

main().catch(error => {
  process.stderr.write(`[wechat-ci-runner] 启动失败：${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
