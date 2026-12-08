import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import zlib from 'zlib';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { CiError } from './errors';

/**
 * 上传包使用标准 tar.gz（ustar）。这里自己实现最小读写器，避免引入额外依赖，
 * 同时把所有不可信输入限制在：普通文件和目录、无链接、无 PAX、路径不越界、大小受限。
 */
export interface ArchiveLimits {
  maxCompressedBytes: number;
  maxUncompressedBytes: number;
  maxFiles: number;
  maxFileBytes: number;
}

export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxCompressedBytes: 64 * 1024 * 1024,
  maxUncompressedBytes: 256 * 1024 * 1024,
  maxFiles: 20_000,
  maxFileBytes: 32 * 1024 * 1024
};

export interface PackResult {
  files: number;
  bytes: number;
  compressedBytes: number;
  sha256: string;
  warnings: string[];
}

export interface ExtractResult {
  files: number;
  bytes: number;
  warnings: string[];
}

interface FileEntry {
  absolute: string;
  relative: string;
  size: number;
}

const BLOCK = 512;

export async function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 收集目录下的普通文件；跳过符号链接/设备/管道等，并返回告警。 */
export async function listRegularFiles(root: string, limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS): Promise<{ files: FileEntry[]; bytes: number; warnings: string[] }> {
  const files: FileEntry[] = [];
  const warnings: string[] = [];
  let bytes = 0;

  async function walk(dir: string, relative: string): Promise<void> {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        warnings.push(`跳过符号链接：${next}`);
        continue;
      }
      if (entry.isDirectory()) {
        await walk(absolute, next);
        continue;
      }
      if (!entry.isFile()) {
        warnings.push(`跳过非普通文件：${next}`);
        continue;
      }
      const stat = await fsp.lstat(absolute);
      if (!stat.isFile()) {
        warnings.push(`跳过非普通文件：${next}`);
        continue;
      }
      if (stat.size > limits.maxFileBytes) {
        throw new CiError('E_PACKAGE_FILE_TOO_LARGE', `单个文件超过上限：${next}（${stat.size} 字节）`, 413);
      }
      bytes += stat.size;
      if (bytes > limits.maxUncompressedBytes) {
        throw new CiError('E_PACKAGE_TOO_LARGE', `上传包解压后超过上限：${limits.maxUncompressedBytes} 字节`, 413);
      }
      if (files.length + 1 > limits.maxFiles) {
        throw new CiError('E_PACKAGE_TOO_MANY_FILES', `上传文件数量超过上限：${limits.maxFiles}`, 413);
      }
      files.push({ absolute, relative: next, size: stat.size });
    }
  }

  await walk(root, '');
  return { files, bytes, warnings };
}

function splitUstarName(relative: string): { name: Buffer; prefix: Buffer } {
  const encoded = Buffer.from(relative, 'utf8');
  if (encoded.length <= 100) return { name: encoded, prefix: Buffer.alloc(0) };
  if (encoded.length > 255) throw new CiError('E_PACKAGE_PATH_TOO_LONG', `路径过长：${relative}`, 400);
  // ustar: name 100 + prefix 155，分割点必须在 '/' 上
  const chars = Array.from(relative);
  for (let index = chars.length - 1; index > 0; index -= 1) {
    if (chars[index] !== '/') continue;
    const prefix = Buffer.from(chars.slice(0, index).join(''), 'utf8');
    const name = Buffer.from(chars.slice(index + 1).join(''), 'utf8');
    if (prefix.length <= 155 && name.length <= 100) return { name, prefix };
  }
  throw new CiError('E_PACKAGE_PATH_TOO_LONG', `路径无法写入 ustar：${relative}`, 400);
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, '0').slice(0, length - 1);
  buffer.write(text, offset, 'ascii');
  buffer[offset + length - 1] = 0;
}

function tarHeader(relative: string, size: number): Buffer {
  const header = Buffer.alloc(BLOCK, 0);
  const { name, prefix } = splitUstarName(relative);
  name.copy(header, 0);
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header[156] = 0x30; // '0' 普通文件
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  writeOctal(header, 329, 8, 0);
  writeOctal(header, 337, 8, 0);
  prefix.copy(header, 345);
  header.fill(0x20, 148, 156);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return header;
}

function padding(size: number): Buffer {
  const remainder = size % BLOCK;
  return remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - remainder, 0);
}

/** 把目录打包成确定性的 tar.gz；路径排序、时间戳归零，便于哈希和幂等。 */
export async function packDirectory(root: string, outFile: string, limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS): Promise<PackResult> {
  const { files, bytes, warnings } = await listRegularFiles(root, limits);
  await fsp.mkdir(path.dirname(outFile), { recursive: true });
  const hash = crypto.createHash('sha256');
  const tee = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    }
  });

  async function* blocks(): AsyncGenerator<Buffer> {
    for (const file of files) {
      yield tarHeader(file.relative, file.size);
      for await (const chunk of fs.createReadStream(file.absolute)) yield chunk as Buffer;
      yield padding(file.size);
    }
    yield Buffer.alloc(BLOCK * 2, 0);
  }

  await pipeline(
    Readable.from(blocks()),
    zlib.createGzip({ level: 9 }),
    tee,
    fs.createWriteStream(outFile, { mode: 0o600 })
  );

  const compressedBytes = (await fsp.stat(outFile)).size;
  if (compressedBytes > limits.maxCompressedBytes) {
    await fsp.rm(outFile, { force: true });
    throw new CiError('E_PACKAGE_COMPRESSED_TOO_LARGE', `压缩包超过上限：${compressedBytes} 字节`, 413);
  }
  return { files: files.length, bytes, compressedBytes, sha256: hash.digest('hex'), warnings };
}

function parseOctal(buffer: Buffer): number {
  const text = buffer.toString('ascii').replace(/\0.*$/, '').trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new CiError('E_ARCHIVE_INVALID', 'tar 头字段不是合法的八进制数', 400);
  return Number.parseInt(text, 8);
}

function validateChecksum(header: Buffer): boolean {
  const expected = parseOctal(header.subarray(148, 156));
  let actual = 0;
  for (let index = 0; index < header.length; index += 1) {
    actual += index >= 148 && index < 156 ? 0x20 : header[index];
  }
  return expected === actual;
}

function safeRelativePath(raw: string): string {
  if (!raw || raw.includes('\0') || raw.includes('\\')) throw new CiError('E_ARCHIVE_UNSAFE_PATH', 'tar 包包含非法路径', 400);
  if (path.posix.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) throw new CiError('E_ARCHIVE_UNSAFE_PATH', `tar 包包含绝对路径：${raw}`, 400);
  const normalized = path.posix.normalize(raw);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new CiError('E_ARCHIVE_UNSAFE_PATH', `tar 包包含路径穿越：${raw}`, 400);
  }
  return normalized;
}

function ensureInside(root: string, relative: string): string {
  const destination = path.resolve(root, relative);
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (destination !== root && !destination.startsWith(prefix)) {
    throw new CiError('E_ARCHIVE_UNSAFE_PATH', `tar 路径越界：${relative}`, 400);
  }
  return destination;
}

/**
 * 安全解包：拒绝链接、PAX、绝对路径、路径穿越、超限条目和压缩炸弹。
 * 只接受我们自己的打包器生成的 ustar 普通文件/目录。
 */
export async function extractArchive(archiveFile: string, destination: string, limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS): Promise<ExtractResult> {
  const compressed = await fsp.readFile(archiveFile);
  if (compressed.length > limits.maxCompressedBytes) {
    throw new CiError('E_PACKAGE_COMPRESSED_TOO_LARGE', `压缩包超过上限：${compressed.length} 字节`, 413);
  }
  let tar: Buffer;
  try {
    tar = zlib.gunzipSync(compressed, { maxOutputLength: limits.maxUncompressedBytes + BLOCK * 4096 });
  } catch (error) {
    const message = (error as Error).message || '';
    if (/maxOutputLength|buffer/i.test(message) || (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
      throw new CiError('E_PACKAGE_BOMB', '压缩包解压后超过上限，已拒绝', 413);
    }
    throw new CiError('E_ARCHIVE_INVALID', `不是合法的 gzip/tar 包：${message}`, 400);
  }

  await fsp.mkdir(destination, { recursive: true, mode: 0o700 });
  const root = path.resolve(destination);
  const warnings: string[] = [];
  let offset = 0;
  let files = 0;
  let bytes = 0;
  let ended = false;

  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    offset += BLOCK;
    if (header.every(byte => byte === 0)) {
      ended = true;
      break;
    }
    if (!validateChecksum(header)) throw new CiError('E_ARCHIVE_INVALID', 'tar 头校验失败', 400);
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const type = String.fromCharCode(header[156] || 0x30);
    if (type === '1' || type === '2') throw new CiError('E_ARCHIVE_LINK', '上传包不允许符号链接或硬链接', 400);
    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') throw new CiError('E_ARCHIVE_UNSUPPORTED', '上传包包含不支持的 tar 扩展头', 400);
    if (type !== '0' && type !== '\0' && type !== '5') throw new CiError('E_ARCHIVE_UNSUPPORTED', `上传包包含不支持的文件类型：${type}`, 400);
    const size = parseOctal(header.subarray(124, 136));
    const raw = prefix ? `${prefix}/${name}` : name;
    const relative = safeRelativePath(raw);
    const target = ensureInside(root, relative);

    if (type === '5') {
      await fsp.mkdir(target, { recursive: true, mode: 0o755 });
      continue;
    }

    if (size > limits.maxFileBytes) throw new CiError('E_PACKAGE_FILE_TOO_LARGE', `单个文件超过上限：${relative}`, 413);
    bytes += size;
    if (bytes > limits.maxUncompressedBytes) throw new CiError('E_PACKAGE_TOO_LARGE', '上传包解压后超过上限', 413);
    files += 1;
    if (files > limits.maxFiles) throw new CiError('E_PACKAGE_TOO_MANY_FILES', '上传文件数量超过上限', 413);
    if (offset + size > tar.length) throw new CiError('E_ARCHIVE_INVALID', `tar 文件被截断：${relative}`, 400);

    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    await fsp.writeFile(target, tar.subarray(offset, offset + size), { mode: 0o644, flag: 'wx' });
    offset += size;
    offset += (BLOCK - (size % BLOCK)) % BLOCK;
  }

  if (!ended) warnings.push('tar 包没有结束标记，已按实际内容解析');
  return { files, bytes, warnings };
}
