export interface AsyncTaskRunnerOptions {
  maxConcurrency?: number;
  onError?: (key: string, err: unknown) => void;
}

interface QueuedTask {
  key: string;
  fn: (signal: AbortSignal) => Promise<void>;
}

/**
 * B3: 异步非阻塞任务执行器：
 * - 内置 inFlightKeys 防重入锁（防止同一 accountKey:activeId 在延时/拉隧道期间被重复入队）
 * - 受控并发上限（默认 4）
 * - 支持优雅排空 drain() 与信号中止 abort()
 */
export class AsyncTaskRunner {
  private readonly maxConcurrency: number;
  private readonly onError?: (key: string, err: unknown) => void;
  private readonly inFlightKeys = new Set<string>();
  private readonly queue: QueuedTask[] = [];
  private activeCount = 0;
  private aborted = false;
  private controller = new AbortController();
  private drainWaiters: Array<() => void> = [];

  constructor(options: AsyncTaskRunnerOptions = {}) {
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? 4);
    this.onError = options.onError;
  }

  public enqueue(key: string, fn: (signal: AbortSignal) => Promise<void>): boolean {
    if (this.aborted) return false;
    const cleanKey = String(key || '').trim();
    if (!cleanKey || this.inFlightKeys.has(cleanKey)) {
      return false;
    }
    this.inFlightKeys.add(cleanKey);
    this.queue.push({ key: cleanKey, fn });
    this.pump();
    return true;
  }

  private pump(): void {
    while (!this.aborted && this.activeCount < this.maxConcurrency && this.queue.length > 0) {
      const item = this.queue.shift();
      if (!item) break;
      this.activeCount += 1;
      Promise.resolve()
        .then(() => item.fn(this.controller.signal))
        .catch((err) => {
          this.onError?.(item.key, err);
        })
        .finally(() => {
          this.activeCount -= 1;
          this.inFlightKeys.delete(item.key);
          this.pump();
          this.resolveDrainIfIdle();
        });
    }
  }

  private resolveDrainIfIdle(): void {
    if (this.activeCount === 0 && this.queue.length === 0) {
      const waiters = this.drainWaiters.splice(0);
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  public isInFlight(key: string): boolean {
    return this.inFlightKeys.has(String(key || '').trim());
  }

  public getInFlightKeys(): string[] {
    return Array.from(this.inFlightKeys);
  }

  public getActiveCount(): number {
    return this.activeCount;
  }

  public getPendingCount(): number {
    return this.queue.length;
  }

  public getTotalCount(): number {
    return this.inFlightKeys.size;
  }

  public drain(timeoutMs?: number): Promise<void> {
    if (this.activeCount === 0 && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const idx = this.drainWaiters.indexOf(done);
        if (idx >= 0) this.drainWaiters.splice(idx, 1);
        resolve();
      };
      const timer =
        timeoutMs && timeoutMs > 0
          ? setTimeout(() => done(), timeoutMs)
          : null;
      this.drainWaiters.push(done);
    });
  }

  public abort(): void {
    this.aborted = true;
    this.controller.abort();
    while (this.queue.length > 0) {
      const dropped = this.queue.shift();
      if (dropped) {
        this.inFlightKeys.delete(dropped.key);
      }
    }
    this.resolveDrainIfIdle();
  }
}
