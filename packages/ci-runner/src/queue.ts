import type { Logger } from './logger';

export type TaskRunner = (id: string) => Promise<void>;

/** 默认并发 1 的 FIFO 队列；同一任务不会重复入队。 */
export class TaskQueue {
  private readonly pending: string[] = [];
  private readonly running = new Set<string>();
  private readonly queued = new Set<string>();
  private closed = false;

  constructor(
    private readonly concurrency: number,
    private readonly runner: TaskRunner,
    private readonly logger?: Logger
  ) {}

  push(id: string): void {
    if (this.closed || this.queued.has(id) || this.running.has(id)) return;
    this.pending.push(id);
    this.queued.add(id);
    this.pump();
  }

  remove(id: string): boolean {
    const index = this.pending.indexOf(id);
    if (index < 0) return false;
    this.pending.splice(index, 1);
    this.queued.delete(id);
    return true;
  }

  has(id: string): boolean {
    return this.queued.has(id) || this.running.has(id);
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  get runningCount(): number {
    return this.running.size;
  }

  get pendingIds(): string[] {
    return [...this.pending];
  }

  get runningIds(): string[] {
    return [...this.running];
  }

  close(): void {
    this.closed = true;
    this.pending.splice(0);
    this.queued.clear();
  }

  private pump(): void {
    while (!this.closed && this.running.size < this.concurrency && this.pending.length > 0) {
      const id = this.pending.shift()!;
      this.queued.delete(id);
      this.running.add(id);
      void this.runner(id)
        .catch(error => {
          this.logger?.error('任务执行器抛出未捕获错误', { taskId: id, error: (error as Error).message });
        })
        .finally(() => {
          this.running.delete(id);
          this.pump();
        });
    }
  }
}
