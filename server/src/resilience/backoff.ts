import type { Rng } from './rng.js';
import type { RetryConfig } from '../shared/types.js';

/**
 * Exponential backoff delay for retry number `retryIndex` (0 = first retry).
 *   ceiling = min(capMs, baseMs * 2^retryIndex)
 *   full jitter: uniform(0, ceiling)   (AWS Architecture Blog, "Exponential Backoff and Jitter")
 *   none:        ceiling
 */
export function backoffDelayMs(retryIndex: number, cfg: Pick<RetryConfig, 'baseMs' | 'capMs' | 'jitter'>, rng: Rng): number {
  if (cfg.baseMs <= 0) return 0;
  const exp = cfg.baseMs * 2 ** Math.min(retryIndex, 30);
  const ceiling = cfg.capMs > 0 ? Math.min(cfg.capMs, exp) : exp;
  return cfg.jitter === 'full' ? rng() * ceiling : ceiling;
}

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);

/**
 * A request may be retried only if repeating it cannot cause a second side effect:
 * either the HTTP method is idempotent by definition, or the caller supplied an idempotency key
 * that the receiving service honours.
 */
export function isRetryEligible(method: string, hasIdempotencyKey: boolean): boolean {
  return IDEMPOTENT_METHODS.has(method.toUpperCase()) || hasIdempotencyKey;
}

export type FailureKind = 'timeout' | 'connect' | 'http_5xx' | 'http_4xx' | 'circuit_open' | 'bulkhead_full';

/** Only transient failures are worth retrying. 4xx is the caller's fault; open breakers and full bulkheads are deliberate shedding. */
export function isRetryableFailure(kind: FailureKind, status?: number): boolean {
  if (kind === 'timeout' || kind === 'connect') return true;
  if (kind === 'http_5xx') return status === 502 || status === 503 || status === 504 || status === 500;
  return false;
}

/**
 * Retry budget (as in Envoy / Finagle): retries may be at most `ratio` of recent first attempts,
 * plus a small floor so a quiet service can still retry. Prevents retry storms by construction.
 * Implemented as a bounded counter: each first attempt deposits `ratio` tokens, each retry withdraws 1.
 */
export class RetryBudget {
  private tokens: number;
  constructor(
    private readonly ratio: number,
    private readonly maxTokens = 50,
    initial = 5,
  ) {
    this.tokens = Math.min(initial, maxTokens);
  }
  deposit(): void {
    this.tokens = Math.min(this.maxTokens, this.tokens + this.ratio);
  }
  tryWithdraw(): boolean {
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
  available(): number {
    return this.tokens;
  }
}
