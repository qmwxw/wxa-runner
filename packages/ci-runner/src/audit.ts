import fs from 'fs';
import path from 'path';
import type { Logger } from './logger';
import { sanitizeActor } from './security';

export interface AuditEntry {
  ip?: string;
  actor?: string | null;
  method: string;
  route: string;
  action?: string;
  appid?: string;
  taskId?: string;
  status?: number;
  ok: boolean;
  message?: string;
}

/** 操作审计写入 logs/audit-YYYY-MM-DD.jsonl；不记录 Token、确认口令或私钥。 */
export class AuditLog {
  constructor(
    private readonly dir: string,
    private readonly logger: Logger
  ) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  write(entry: AuditEntry): void {
    const record = {
      time: new Date().toISOString(),
      ip: entry.ip || null,
      actor: sanitizeActor(entry.actor),
      method: entry.method,
      route: entry.route,
      action: entry.action || null,
      appid: entry.appid || null,
      taskId: entry.taskId || null,
      status: entry.status ?? null,
      ok: entry.ok,
      message: entry.message ? this.logger.redact(entry.message) : null
    };
    const file = path.join(this.dir, `audit-${new Date().toISOString().slice(0, 10)}.jsonl`);
    try {
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch (error) {
      this.logger.warn('审计日志写入失败', { error: (error as Error).message });
    }
  }
}
