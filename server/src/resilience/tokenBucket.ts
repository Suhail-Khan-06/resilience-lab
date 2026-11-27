import { systemClock, type Clock } from './clock.js';

export interface TokenBucketOptions {
  /** Maximum burst size (tokens the bucket can hold). */
  capacity: number;
  /** Sustained refill rate in tokens per second. */
  refillPerSec: number;
  clock?: Clock;
}

/**
 * Token bucket rate limiter with lazy refill: O(1) time and O(1) space per decision, no timers.
 * tokens(t) = min(capacity, tokens(t0) + (t - t0) * refillPerSec)
 */
export class TokenBucket {
  readonly capacity: number;
  readonly refillPerSec: number;
  private tokens: number;
  private last: number;
  private readonly clock: Clock;

  constructor(opts: TokenBucketOptions) {
    if (!(opts.capacity > 0)) throw new RangeError('capacity must be > 0');
    if (!(opts.refillPerSec > 0)) throw new RangeError('refillPerSec must be > 0');
    this.capacity = opts.capacity;
    this.refillPerSec = opts.refillPerSec;
    this.clock = opts.clock ?? systemClock;
    this.tokens = opts.capacity;
    this.last = this.clock();
  }

  private refill(): void {
    const now = this.clock();
    const elapsedSec = Math.max(0, now - this.last) / 1000;
    this.last = now;
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSec);
  }

  /** Try to take `n` tokens atomically. Returns false (and takes nothing) if not enough are available. */
  tryRemove(n = 1): boolean {
    this.refill();
    if (this.tokens >= n) {
      this.tokens -= n;
      return true;
    }
    return false;
  }

  available(): number {
    this.refill();
    return this.tokens;
  }
}
