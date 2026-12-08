import { redactText } from './security';

export type LogLevel = 'info' | 'warn' | 'error';

export interface LoggerOptions {
  /** 运行期密钥提供器，确保 token 不会被写进日志 */
  secrets?: () => Array<string | undefined | null>;
  keyDirs?: string[];
  echo?: boolean;
}

/** JSON 行日志输出到 stdout/stderr；轮转交给 Docker json-file。 */
export class Logger {
  constructor(private readonly options: LoggerOptions = {}) {}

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
    if (this.options.echo !== false) {
      const output = level === 'error' ? process.stderr : process.stdout;
      output.write(`${JSON.stringify(entry)}\n`);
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
