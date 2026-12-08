import fs from 'fs';
import path from 'path';
import { redactText } from './security';

export type LogLevel = 'info' | 'warn' | 'error';

export interface LoggerOptions {
  dir?: string;
  /** 运行期密钥提供器，确保 token/确认口令不会被写进日志 */
  secrets?: () => Array<string | undefined | null>;
  keyDirs?: string[];
  maxBytes?: number;
  maxFiles?: number;
  echo?: boolean;
}

/** JSON 行日志 + 按大小轮转；所有字符串统一脱敏。Docker 侧另有 json-file 轮转。 */
export class Logger {
  private readonly maxBytes: number;
  private readonly maxFiles: number;

  constructor(private readonly options: LoggerOptions = {}) {
    this.maxBytes = options.maxBytes || 10 * 1024 * 1024;
    this.maxFiles = options.maxFiles || 3;
    if (options.dir) fs.mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  }

  info(message: string, context?: Record<string, unknown>): void {
    this.write('info', message, context);
  }

  warn(message: string, context?: Record<string, unknown>): void {
    this.write('warn', message, context);
  }

  error(message: string, context?: Record<string, unknown>): void {
    this.write('error', message, context);
  }

  redact(value: unknown): string {
    return redactText(value, this.options.secrets?.() || [], this.options.keyDirs || []);
  }

  private write(level: LogLevel, message: string, context?: Record<string, unknown>): void {
    const secrets = this.options.secrets?.() || [];
    const keyDirs = this.options.keyDirs || [];
    const entry = {
      time: new Date().toISOString(),
      level,
      message: redactText(message, secrets, keyDirs),
      ...(context ? { context: redactValue(context, secrets, keyDirs) } : {})
    };
    const line = `${JSON.stringify(entry)}\n`;
    if (this.options.echo !== false) {
      const output = level === 'error' ? process.stderr : process.stdout;
      output.write(line);
    }
    if (this.options.dir) this.appendRotating(line);
  }

  private appendRotating(line: string): void {
    const dir = this.options.dir!;
    const file = path.join(dir, 'runner.log');
    try {
      const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      if (size + Buffer.byteLength(line) > this.maxBytes) this.rotate(file);
      fs.appendFileSync(file, line, { mode: 0o600 });
    } catch (error) {
      process.stderr.write(`${JSON.stringify({ level: 'error', message: '日志写入失败', error: (error as Error).message })}\n`);
    }
  }

  private rotate(file: string): void {
    for (let index = this.maxFiles - 1; index >= 1; index -= 1) {
      const from = index === 1 ? file : `${file}.${index - 1}`;
      const to = `${file}.${index}`;
      if (fs.existsSync(from)) fs.renameSync(from, to);
    }
  }
}

function redactValue(value: unknown, secrets: Array<string | undefined | null>, keyDirs: string[]): unknown {
  if (typeof value === 'string') return redactText(value, secrets, keyDirs);
  if (Array.isArray(value)) return value.map(item => redactValue(item, secrets, keyDirs));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = /token|secret|password|private|key/i.test(key) ? '<redacted>' : redactValue(item, secrets, keyDirs);
    }
    return result;
  }
  return value;
}
