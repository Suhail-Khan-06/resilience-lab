export class BulkheadRejectedError extends Error {
  constructor(public readonly reason: 'full' | 'queue_timeout') {
    super(`bulkhead rejected: ${reason}`);
  }
}

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout | null;
}

/**
 * Bulkhead: caps concurrent executions of a protected resource so one slow dependency cannot
 * consume every worker. Optional bounded FIFO wait queue. Immediate admit/reject is O(1); with a queue, handing
 * a slot over uses Array.shift() and timeout removal uses indexOf+splice, both O(q) worst case (q is bounded).
 * With maxQueue = 0 an over-limit call is rejected immediately (fail fast).
 */
export class Bulkhead {
  private active = 0;
  private peak = 0;
  private readonly queue: Waiter[] = [];
  private rejected = 0;

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueue = 0,
    private readonly queueTimeoutMs = 1000,
  ) {
    if (maxConcurrent < 1) throw new RangeError('maxConcurrent must be >= 1');
  }

  get inFlight(): number {
    return this.active;
  }
  get queued(): number {
    return this.queue.length;
  }
  get peakInFlight(): number {
    return this.peak;
  }
  get rejectedCount(): number {
    return this.rejected;
  }

  acquire(): Promise<() => void> {
    if (this.active < this.maxConcurrent) {
      this.active++;
      this.peak = Math.max(this.peak, this.active);
      return Promise.resolve(this.makeRelease());
    }
    if (this.queue.length >= this.maxQueue) {
      this.rejected++;
      return Promise.reject(new BulkheadRejectedError('full'));
    }
    return new Promise((resolve, reject) => {
      const w: Waiter = { resolve, reject, timer: null };
      w.timer = setTimeout(() => {
        const i = this.queue.indexOf(w);
        if (i >= 0) this.queue.splice(i, 1);
        this.rejected++;
        reject(new BulkheadRejectedError('queue_timeout'));
      }, this.queueTimeoutMs);
      this.queue.push(w);
    });
  }

  private makeRelease(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.queue.shift();
      if (next) {
        if (next.timer) clearTimeout(next.timer);
        // hand the slot directly to the waiter: active count unchanged
        next.resolve(this.makeRelease());
      } else {
        this.active--;
      }
    };
  }
}

/**
 * Bounded worker pool used by the services to model finite capacity (a request holds a slot for
 * its whole lifetime). Same mechanics as Bulkhead, but overflow beyond the queue is an overload
 * signal, not a protection mechanism, and queue depth is observable.
 */
export class WorkPool {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  maxActive = 0;
  maxQueued = 0;
  overloadRejections = 0;

  constructor(
    public concurrency: number,
    public queueLimit: number,
  ) {}

  get inFlight(): number {
    return this.active;
  }
  get queued(): number {
    return this.waiters.length;
  }

  /** Resolves to a release function, or null if the queue is full (caller should answer 503). */
  async acquire(): Promise<(() => void) | null> {
    if (this.active < this.concurrency) {
      this.active++;
      this.maxActive = Math.max(this.maxActive, this.active);
      return () => this.release();
    }
    if (this.waiters.length >= this.queueLimit) {
      this.overloadRejections++;
      return null;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
      this.maxQueued = Math.max(this.maxQueued, this.waiters.length);
    });
    // slot handed over directly by release()
    this.maxActive = Math.max(this.maxActive, this.active);
    return () => this.release();
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active--;
  }

  resetStats(): void {
    this.maxActive = this.active;
    this.maxQueued = this.waiters.length;
    this.overloadRejections = 0;
  }
}
