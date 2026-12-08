import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { packDirectory, DEFAULT_ARCHIVE_LIMITS, type ArchiveLimits, type PackResult } from './archive';
import { CiError } from './errors';
import { isValidAppId } from './security';

/**
 * 上传产物只包含小程序客户端运行所需内容：
 * - project.config.json（清洗掉云函数/私有配置）
 * - miniprogramRoot 目录（原样保留 miniprogram_npm）
 * - ext.json 等必要的根级运行配置
 * 不复制整个 Git 仓库，也不复制 node_modules、测试产物、日志、Mock/Setup 和任何私钥。
 */
export interface ProjectConfig {
  appid?: string;
  projectname?: string;
  miniprogramRoot?: string;
  compileType?: string;
  pluginRoot?: string;
  setting?: Record<string, unknown>;
  packOptions?: { ignore?: unknown[]; include?: unknown[] };
  [key: string]: unknown;
}

export interface ProjectManifest {
  projectRoot: string;
  configFile: string;
  config: ProjectConfig;
  appid: string;
  miniprogramRoot: string;
  miniprogramDir: string;
}

export interface BuildUploadPackageOptions {
  projectRoot: string;
  appid: string;
  outFile: string;
  workDir: string;
  limits?: ArchiveLimits;
}

export interface BuildUploadPackageResult extends PackResult {
  stagingDir: string;
  miniprogramRoot: string;
  config: ProjectConfig;
}

const SKIP_DIRS = new Set([
  '.git', '.svn', '.hg', '.idea', '.vscode', '.claude', '.qoder', '.github', '.husky',
  'node_modules', 'test-results', 'playwright-report', 'coverage', '.nyc_output',
  '.preview', '.tmp', 'screenshots', '.wxa-runner', 'cloudfunctions', 'cloudfunction'
]);

const SKIP_FILE_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /^\.env(\..*)?$/i, reason: '环境变量文件' },
  { pattern: /\.key$/i, reason: '私钥文件扩展名' },
  { pattern: /\.(p12|pfx)$/i, reason: '证书私钥文件' },
  { pattern: /^(id_rsa|id_dsa|id_ecdsa|id_ed25519)$/i, reason: 'SSH 私钥' },
  { pattern: /\.(token|secret)$/i, reason: '令牌文件' },
  { pattern: /^project\.private\.config\.json$/i, reason: '本地私有配置' },
  { pattern: /^wxa\.setup\.(js|ts|mjs|cjs)$/i, reason: '本地 Mock/Setup' },
  { pattern: /\.log$/i, reason: '开发日志' },
  { pattern: /\.tsbuildinfo$/i, reason: '构建缓存' }
];

const SECRET_TEXT_EXTENSIONS = new Set([
  '.js', '.cjs', '.mjs', '.ts', '.json', '.wxml', '.wxss', '.wxs', '.html', '.css',
  '.txt', '.md', '.yaml', '.yml', '.ini', '.conf', '.config', '.properties', '.sh', '.pem'
]);

export function readProjectConfig(projectRoot: string): ProjectManifest {
  const configFile = path.join(projectRoot, 'project.config.json');
  if (!fs.existsSync(configFile)) throw new CiError('E_PROJECT_CONFIG', '缺少 project.config.json', 400);
  let config: ProjectConfig;
  try {
    config = JSON.parse(fs.readFileSync(configFile, 'utf8')) as ProjectConfig;
  } catch (error) {
    throw new CiError('E_PROJECT_CONFIG', `project.config.json 不是合法 JSON：${(error as Error).message}`, 400);
  }
  const rawRoot = typeof config.miniprogramRoot === 'string' && config.miniprogramRoot ? config.miniprogramRoot : './';
  const normalized = rawRoot.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
  const miniprogramDir = path.resolve(projectRoot, normalized || '.');
  const prefix = projectRoot.endsWith(path.sep) ? projectRoot : `${projectRoot}${path.sep}`;
  if (miniprogramDir !== projectRoot && !miniprogramDir.startsWith(prefix)) {
    throw new CiError('E_PROJECT_CONFIG', 'miniprogramRoot 不能指向项目目录之外', 400);
  }
  if (!fs.existsSync(miniprogramDir) || !fs.statSync(miniprogramDir).isDirectory()) {
    throw new CiError('E_PROJECT_CONFIG', `miniprogramRoot 不存在：${rawRoot}`, 400);
  }
  const appJson = path.join(miniprogramDir, 'app.json');
  if (!fs.existsSync(appJson)) throw new CiError('E_PROJECT_CONFIG', '小程序目录里没有 app.json', 400);
  try {
    const parsed = JSON.parse(fs.readFileSync(appJson, 'utf8')) as { pages?: unknown };
    if (!Array.isArray(parsed.pages) || parsed.pages.length === 0) {
      throw new Error('app.json 缺少 pages');
    }
  } catch (error) {
    throw new CiError('E_PROJECT_CONFIG', `app.json 不合法：${(error as Error).message}`, 400);
  }
  const appid = typeof config.appid === 'string' ? config.appid.trim() : '';
  if (!isValidAppId(appid)) throw new CiError('E_PROJECT_CONFIG', `project.config.json 里的 appid 不合法：${appid || '空'}`, 400);
  if (config.compileType && config.compileType !== 'miniprogram') {
    throw new CiError('E_PROJECT_TYPE', `只支持 compileType=miniprogram，当前是 ${config.compileType}`, 400);
  }
  return {
    projectRoot: path.resolve(projectRoot),
    configFile,
    config,
    appid,
    miniprogramRoot: normalized,
    miniprogramDir
  };
}

/** 校验项目 AppID 与调用方一致；不一致时明确拒绝，避免传错账号。 */
export function assertProjectAppId(manifest: ProjectManifest, expectedAppid: string): void {
  if (!isValidAppId(expectedAppid)) throw new CiError('E_APPID_INVALID', `appid 不合法：${expectedAppid || '空'}`, 400);
  if (manifest.appid.toLowerCase() !== expectedAppid.toLowerCase()) {
    throw new CiError('E_APPID_MISMATCH', `AppID 不一致：项目 ${manifest.appid}，请求 ${expectedAppid}`, 409);
  }
}

export function sanitizedConfig(config: ProjectConfig): ProjectConfig {
  const next: ProjectConfig = { ...config };
  // 服务端云函数、模板和其他后端目录不进入小程序客户端包
  delete next.cloudfunctionRoot;
  delete next.cloudbaseRoot;
  delete next.cloudfunctionTemplateRoot;
  if (typeof next.miniprogramRoot === 'string') next.miniprogramRoot = next.miniprogramRoot.replace(/\\/g, '/');
  if (next.packOptions && typeof next.packOptions === 'object') {
    const include = Array.isArray(next.packOptions.include) ? next.packOptions.include : undefined;
    const ignore = Array.isArray(next.packOptions.ignore) ? next.packOptions.ignore : undefined;
    next.packOptions = { ...next.packOptions, ...(include ? { include } : {}), ...(ignore ? { ignore } : {}) };
  }
  return next;
}

function shouldSkipDir(name: string): boolean {
  return SKIP_DIRS.has(name) || name.startsWith('.tmp');
}

function skipFileReason(name: string): string | null {
  for (const item of SKIP_FILE_PATTERNS) {
    if (item.pattern.test(name)) return item.reason;
  }
  return null;
}

async function assertNoPrivateKey(file: string, relative: string): Promise<void> {
  const stat = await fsp.lstat(file);
  if (stat.size > 1_000_000) return;
  if (!SECRET_TEXT_EXTENSIONS.has(path.extname(file).toLowerCase()) && !/^[^/.]+$/.test(path.basename(file))) return;
  const buffer = await fsp.readFile(file);
  if (buffer.includes('BEGIN') && /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(buffer.toString('utf8'))) {
    throw new CiError('E_PACKAGE_SECRET', `上传目录里发现私钥内容，已拒绝打包：${relative}`, 400);
  }
}

interface CopyStats {
  files: number;
  bytes: number;
  warnings: string[];
  miniprogramNpm: boolean;
}

/** 复制应用目录，跳过敏感文件、依赖目录、测试产物和符号链接。 */
async function copyFiltered(source: string, destination: string, relativeRoot: string, stats: CopyStats): Promise<void> {
  const entries = await fsp.readdir(source, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  await fsp.mkdir(destination, { recursive: true, mode: 0o755 });
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    const relative = relativeRoot ? `${relativeRoot}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      stats.warnings.push(`跳过符号链接：${relative}`);
      continue;
    }
    if (entry.isDirectory()) {
      if (entry.name === 'miniprogram_npm') stats.miniprogramNpm = true;
      if (shouldSkipDir(entry.name)) continue;
      await copyFiltered(from, to, relative, stats);
      continue;
    }
    if (!entry.isFile()) {
      stats.warnings.push(`跳过非普通文件：${relative}`);
      continue;
    }
    const reason = skipFileReason(entry.name);
    if (reason) {
      stats.warnings.push(`跳过${reason}：${relative}`);
      continue;
    }
    await assertNoPrivateKey(from, relative);
    const stat = await fsp.lstat(from);
    stats.files += 1;
    stats.bytes += stat.size;
    await fsp.mkdir(path.dirname(to), { recursive: true, mode: 0o755 });
    await fsp.copyFile(from, to);
    await fsp.chmod(to, 0o644);
  }
}

/**
 * 在 workDir 里生成临时 staging 和 tar.gz。调用方负责在任务结束后删除 workDir。
 * outFile 可以放在 workDir 之外，便于直接作为上传文件。
 */
export async function buildUploadPackage(options: BuildUploadPackageOptions): Promise<BuildUploadPackageResult> {
  const limits = options.limits || DEFAULT_ARCHIVE_LIMITS;
  const manifest = readProjectConfig(options.projectRoot);
  assertProjectAppId(manifest, options.appid);
  const staging = path.join(options.workDir, 'staging');
  await fsp.rm(staging, { recursive: true, force: true });
  await fsp.mkdir(staging, { recursive: true, mode: 0o700 });
  const stats: CopyStats = { files: 0, bytes: 0, warnings: [], miniprogramNpm: false };

  const rootIsApp = manifest.miniprogramRoot === '';
  if (rootIsApp) {
    await copyFiltered(manifest.projectRoot, staging, '', stats);
    // 根目录即小程序目录时，避免把原始私有配置复制进去
    await fsp.rm(path.join(staging, 'project.config.json'), { force: true });
    await fsp.rm(path.join(staging, 'project.private.config.json'), { force: true });
    await fsp.rm(path.join(staging, 'package.json'), { force: true });
    await fsp.rm(path.join(staging, 'package-lock.json'), { force: true });
    await fsp.rm(path.join(staging, 'pnpm-lock.yaml'), { force: true });
  } else {
    const target = path.join(staging, manifest.miniprogramRoot);
    await copyFiltered(manifest.miniprogramDir, target, manifest.miniprogramRoot, stats);
    // 少量根级运行配置需要跟随；miniprogramRoot 内部的 sitemap 已随目录复制
    for (const name of ['ext.json', 'sitemap.json']) {
      const file = path.join(manifest.projectRoot, name);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        await fsp.copyFile(file, path.join(staging, name));
      }
    }
  }

  // 只保留允许随包分发的配置字段
  const config = sanitizedConfig(manifest.config);
  config.appid = manifest.appid;
  await fsp.writeFile(path.join(staging, 'project.config.json'), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o644 });

  const stagedManifest = readProjectConfig(staging);
  assertProjectAppId(stagedManifest, options.appid);

  const npmDir = path.join(staging, manifest.miniprogramRoot, 'miniprogram_npm');
  if (stats.miniprogramNpm && !fs.existsSync(npmDir)) {
    throw new CiError('E_PACKAGE_NPM_MISSING', '源目录有 miniprogram_npm，但打包结果里丢失了', 500);
  }

  const packed = await packDirectory(staging, options.outFile, limits);
  // staging 由调用方连同 workDir 一起清理；本地 miniprogram-ci 需要读取它
  return {
    ...packed,
    warnings: [...new Set([...stats.warnings, ...packed.warnings])],
    stagingDir: staging,
    miniprogramRoot: manifest.miniprogramRoot,
    config
  };
}

/** 远程执行器在解包后再检查一次：禁止私钥/密钥文件进入构建目录。 */
export async function assertPackageTreeIsClean(root: string): Promise<void> {
  async function walk(dir: string, relative: string): Promise<void> {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new CiError('E_PACKAGE_SECRET', `上传包包含符号链接：${next}`, 400);
      if (entry.isDirectory()) {
        await walk(absolute, next);
        continue;
      }
      if (!entry.isFile()) throw new CiError('E_PACKAGE_SECRET', `上传包包含非普通文件：${next}`, 400);
      if (skipFileReason(entry.name)) throw new CiError('E_PACKAGE_SECRET', `上传包包含禁止文件（${skipFileReason(entry.name)}）：${next}`, 400);
      await assertNoPrivateKey(absolute, next);
    }
  }
  await walk(root, '');
}
