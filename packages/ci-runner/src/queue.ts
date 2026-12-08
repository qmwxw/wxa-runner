import type { Logger } from './logger';

export type TaskRunner = (id: string) => Promise<void>;

/** 单并发 FIFO 队列；同一任务不会重复入队。 */
export class TaskQueue {
  private readonly pending: string[] = [];
  private readonly active = new Set<string>();
  private readonly queued = new Set<string>();
  private closed = false;

  constructor(
    private readonly runner: TaskRunner,
    private readonly logger?: Logger
  ) {}

  push(id: string): void {
    if (this.closed || this.queued.has(id) || this.active.has(id)) return;
    this.pending.push(id);
    this.queued.add(id);
    this.pump();
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  get runningCount(): number {
    return this.active.size;
  }

  close(): void {
    this.closed = true;
    this.pending.splice(0);
    this.queued.clear();
  }

  private pump(): void {
    while (!this.closed && this.active.size < 1 && this.pending.length > 0) {
      const id = this.pending.shift()!;
      this.queued.delete(id);
      this.active.add(id);
      void this.runner(id)
        .catch(error => {
          this.logger?.error('任务执行器抛出未捕获错误', { taskId: id, error: (error as Error).message });
        })
        .finally(() => {
          this.active.delete(id);
          this.pump();
        });
    }
  }
}
