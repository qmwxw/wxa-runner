import net from 'net';

/** 分配和回收项目端口；同一个进程内串行检查，避免两个项目抢到同一个端口 */
export class PortAllocator {
  private readonly used = new Set<number>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly range: { start: number; end: number } = { start: 3400, end: 3999 },
    private readonly reserved: number[] = [3300]
  ) {}

  /** 指定 preferred 时优先复用；不可用则从范围里找空闲端口 */
  allocate(preferred?: number): Promise<number> {
    const task = this.queue.then(() => this.allocateNow(preferred));
    this.queue = task.catch(() => undefined);
    return task;
  }

  release(port: number | null | undefined): void {
    if (port) this.used.delete(port);
  }

  isUsed(port: number): boolean {
    return this.used.has(port);
  }

  private async allocateNow(preferred?: number): Promise<number> {
    if (preferred && this.valid(preferred) && !this.used.has(preferred) && (await isFree(preferred))) {
      this.used.add(preferred);
      return preferred;
    }
    for (let port = this.range.start; port <= this.range.end; port++) {
      if (this.used.has(port) || this.reserved.includes(port)) continue;
      if (await isFree(port)) {
        this.used.add(port);
        return port;
      }
    }
    throw new Error(`端口范围 ${this.range.start}-${this.range.end} 已用完`);
  }

  private valid(port: number): boolean {
    return Number.isInteger(port) && port >= this.range.start && port <= this.range.end && !this.reserved.includes(port);
  }
}

export function isFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}