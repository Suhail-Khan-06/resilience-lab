import { backoffDelayMs, isRetryEligible, isRetryableFailure, RetryBudget, type FailureKind } from './backoff.js';
import { Bulkhead, BulkheadRejectedError } from './bulkhead.js';
import { CircuitBreaker, type Permit } from './circuitBreaker.js';
import { sleep } from './clock.js';
import type { Rng } from './rng.js';
import type { BreakerState, DownstreamCounters, DownstreamPolicy } from '../shared/types.js';

export interface CallRequest {
  method: string;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** If set, the request is sent with Idempotency-Key and becomes retry-eligible even for POST. */
  idempotencyKey?: string;
}

export interface CallResult {
  ok: boolean;
  status: number;
  body: unknown;
  headers: Record<string, string>;
  attempts: number;
  retries: number;
  kind: FailureKind | null;
  durationMs: number;
  /** True when the downstream itself reported a deliberate rejection (x-rejected-by header). */
  remote?: boolean;
}

export type BreakerEvent = (target: string, from: BreakerState, to: BreakerState, reason: string) => void;

export interface ResilientClientOptions {
  rng: Rng;
  onBreakerTransition?: BreakerEvent;
  fetchImpl?: typeof fetch;
}

export function emptyCounters(): DownstreamCounters {
  return { calls: 0, attempts: 0, retries: 0, retriesDeniedByBudget: 0, timeouts: 0, connectErrors: 0, httpErrors: 0, breakerRejections: 0, bulkheadRejections: 0, successes: 0 };
}

/**
 * HTTP client for one downstream service that composes the resilience mechanisms in a fixed order:
 *
 *   bulkhead.acquire -> loop { breaker.tryAcquire -> timed attempt -> breaker.record ->
 *                              retry decision (eligibility, retryable kind, budget, backoff) }
 *
 * Bulkhead wraps the whole call including retries and backoff sleeps, so retries cannot raise
 * concurrency beyond the limit. Each mechanism is optional (null in the policy = disabled).
 */
export class ResilientClient {
  counters: DownstreamCounters = emptyCounters();
  private breaker: CircuitBreaker | null = null;
  private bulkhead: Bulkhead | null = null;
  private budget: RetryBudget | null = null;
  private readonly fetchImpl: typeof fetch;
  private rng: Rng;

  constructor(
    readonly target: string,
    private baseUrl: string,
    private policy: DownstreamPolicy,
    private readonly opts: ResilientClientOptions,
  ) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.rng = opts.rng;
    this.build();
  }

  /** Swap the jitter RNG (done per run with a seed derived from the experiment seed). */
  setRng(rng: Rng): void {
    this.rng = rng;
  }

  resetCounters(): void {
    this.counters = emptyCounters();
  }

  /** Replace policy and rebuild all state machines (used at the start of every experiment run). */
  configure(policy: DownstreamPolicy, baseUrl?: string): void {
    this.policy = policy;
    if (baseUrl) this.baseUrl = baseUrl;
    this.build();
    this.counters = emptyCounters();
  }

  private build(): void {
    const p = this.policy;
    this.breaker = p.breaker ? new CircuitBreaker(p.breaker) : null;
    this.breaker?.onTransition((from, to, reason) => this.opts.onBreakerTransition?.(this.target, from, to, reason));
    this.bulkhead = p.bulkhead ? new Bulkhead(p.bulkhead.maxConcurrent, p.bulkhead.maxQueue) : null;
    this.budget = p.retry && p.retry.budgetRatio !== null ? new RetryBudget(p.retry.budgetRatio) : null;
  }

  breakerState(): BreakerState | null {
    return this.breaker ? this.breaker.getState() : null;
  }
  bulkheadStats(): { inFlight: number; queued: number } | null {
    return this.bulkhead ? { inFlight: this.bulkhead.inFlight, queued: this.bulkhead.queued } : null;
  }

  async call(req: CallRequest): Promise<CallResult> {
    const started = performance.now();
    this.counters.calls++;
    let release: (() => void) | null = null;
    if (this.bulkhead) {
      try {
        release = await this.bulkhead.acquire();
      } catch (e) {
        if (e instanceof BulkheadRejectedError) {
          this.counters.bulkheadRejections++;
          return this.fail('bulkhead_full', 503, 0, 0, started);
        }
        throw e;
      }
    }
    try {
      return await this.callWithRetries(req, started);
    } finally {
      release?.();
    }
  }

  private async callWithRetries(req: CallRequest, started: number): Promise<CallResult> {
    const retryCfg = this.policy.retry;
    const eligible = isRetryEligible(req.method, Boolean(req.idempotencyKey));
    const maxRetries = retryCfg && eligible ? retryCfg.maxRetries : 0;
    this.budget?.deposit();
    let attempts = 0;
    let retries = 0;
    for (;;) {
      let permit: Permit = { allowed: true, probe: false, generation: 0 }; // placeholder when no breaker is configured
      if (this.breaker) {
        permit = this.breaker.tryAcquire();
        if (!permit.allowed) {
          this.counters.breakerRejections++;
          return this.fail('circuit_open', 503, attempts, retries, started);
        }
      }
      attempts++;
      this.counters.attempts++;
      const res = await this.attempt(req, attempts, retries, started);
      if (this.breaker) {
        const failure = res.kind === 'timeout' || res.kind === 'connect' || res.kind === 'http_5xx' || res.remote === true;
        if (failure) this.breaker.recordFailure(permit);
        else this.breaker.recordSuccess(permit);
      }
      if (res.ok) {
        this.counters.successes++;
        return res;
      }
      if (retries < maxRetries && res.kind && isRetryableFailure(res.kind, res.status)) {
        if (this.budget && !this.budget.tryWithdraw()) {
          this.counters.retriesDeniedByBudget++;
          return res;
        }
        const delay = retryCfg ? backoffDelayMs(retries, retryCfg, this.rng) : 0;
        retries++;
        this.counters.retries++;
        if (delay > 0) await sleep(delay);
        continue;
      }
      return res;
    }
  }

  private async attempt(req: CallRequest, attempts: number, retries: number, started: number): Promise<CallResult> {
    const headers: Record<string, string> = { ...(req.headers ?? {}) };
    if (req.idempotencyKey) headers['idempotency-key'] = req.idempotencyKey;
    let body: string | undefined;
    if (req.body !== undefined) {
      body = JSON.stringify(req.body);
      headers['content-type'] = 'application/json';
    }
    try {
      const r = await this.fetchImpl(this.baseUrl + req.path, {
        method: req.method,
        headers,
        body,
        signal: AbortSignal.timeout(this.policy.timeoutMs),
      });
      const text = await r.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      const hdrs: Record<string, string> = {};
      r.headers.forEach((v, k) => (hdrs[k] = v));
      const durationMs = performance.now() - started;
      if (r.status >= 200 && r.status < 300) {
        return { ok: true, status: r.status, body: parsed, headers: hdrs, attempts, retries, kind: null, durationMs };
      }
      this.counters.httpErrors++;
      // A deliberate rejection further downstream (breaker/bulkhead) is propagated as such and never retried.
      const rejectedBy = hdrs['x-rejected-by'];
      if (r.status >= 500 && (rejectedBy === 'circuit_breaker' || rejectedBy === 'bulkhead')) {
        const rk: FailureKind = rejectedBy === 'circuit_breaker' ? 'circuit_open' : 'bulkhead_full';
        return { ok: false, status: r.status, body: parsed, headers: hdrs, attempts, retries, kind: rk, durationMs, remote: true };
      }
      const kind: FailureKind = r.status >= 500 ? 'http_5xx' : 'http_4xx';
      return { ok: false, status: r.status, body: parsed, headers: hdrs, attempts, retries, kind, durationMs };
    } catch (e) {
      const name = (e as { name?: string }).name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        this.counters.timeouts++;
        return this.fail('timeout', 504, attempts, retries, started);
      }
      this.counters.connectErrors++;
      return this.fail('connect', 502, attempts, retries, started);
    }
  }

  private fail(kind: FailureKind, status: number, attempts: number, retries: number, started: number): CallResult {
    return { ok: false, status, body: null, headers: {}, attempts, retries, kind, durationMs: performance.now() - started };
  }
}
