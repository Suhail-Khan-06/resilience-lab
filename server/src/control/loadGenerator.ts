import { mulberry32 } from '../resilience/rng.js';
import type { Outcome } from '../shared/types.js';
import { CATALOG_SIZE } from '../services/catalog.js';
import type { MetricsCollector } from './metrics.js';

export interface LoadPhase {
  durationMs: number;
  rps: number;
}

export interface LoadOptions {
  /** Gateway base URL. Fixed by the server: never taken from user input. */
  gatewayUrl: string;
  phases: LoadPhase[];
  orderRatio: number;
  clientTimeoutMs: number;
  maxInFlight: number;
  seed: number;
  collector: MetricsCollector;
  signal: AbortSignal;
  runTag: string;
  /** Optional shared time origin (performance.now() value) so timestamps match the orchestrator's. */
  t0?: number;
  /** Called when a phase boundary is crossed (index of the phase that just started). */
  onPhaseStart?: (index: number) => void | Promise<void>;
}

/** Map one HTTP outcome to the metric taxonomy. See shared/types.ts Outcome. */
export function classify(status: number, headers: { get(name: string): string | null }): Outcome {
  if (status === 429 || headers.get('x-rejected-by') === 'rate_limiter') return 'rate_limited';
  const rejectedBy = headers.get('x-rejected-by');
  if (rejectedBy === 'circuit_breaker' || rejectedBy === 'bulkhead') return 'rejected';
  if (status === 504) return 'timeout';
  if (status >= 200 && status < 300) return headers.get('x-degraded') ? 'degraded' : 'success';
  return 'failed';
}

/**
 * Open-loop load generator: requests are issued on a schedule independent of response times
 * (avoiding coordinated omission), bounded by maxInFlight. If the bound is hit, the request is NOT sent
 * and is counted in clientDropped (reported, never hidden).
 * The request mix, item choice and hot-set skew come from a seeded PRNG.
 */
export async function runLoad(opts: LoadOptions): Promise<void> {
  const { collector, signal } = opts;
  const rng = mulberry32(opts.seed);
  const t0 = opts.t0 ?? performance.now();
  let seq = 0;
  const pending = new Set<Promise<void>>();

  const issue = (): void => {
    const n = seq++;
    if (collector.active >= opts.maxInFlight) {
      collector.drop();
      return;
    }
    const isOrder = rng() < opts.orderRatio;
    // 80% of traffic targets 20 hot items so the stale-cache fallback has realistic hit rates
    const itemId = (rng() < 0.8 ? Math.floor(rng() * 20) : Math.floor(rng() * CATALOG_SIZE)) + 1;
    const start = performance.now();
    const tIssue = start - t0;
    collector.begin(tIssue);
    const p = (async () => {
      let outcome: Outcome = 'failed';
      let status = 0;
      try {
        const r = isOrder
          ? await fetch(`${opts.gatewayUrl}/api/orders`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'idempotency-key': `${opts.runTag}-${n}` },
              body: JSON.stringify({ itemId, qty: 1 + Math.floor(rng() * 3) }),
              signal: AbortSignal.timeout(opts.clientTimeoutMs),
            })
          : await fetch(`${opts.gatewayUrl}/api/catalog/items/${itemId}`, { signal: AbortSignal.timeout(opts.clientTimeoutMs) });
        status = r.status;
        await r.arrayBuffer(); // include body transfer in latency
        outcome = classify(r.status, r.headers);
      } catch (e) {
        const name = (e as { name?: string }).name;
        outcome = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'failed';
      }
      collector.end({ t: tIssue, latencyMs: performance.now() - start, outcome, status, kind: isOrder ? 'order' : 'catalog' });
    })();
    pending.add(p);
    void p.finally(() => pending.delete(p));
  };

  // Phases follow an absolute schedule measured from t0, so awaiting onPhaseStart (fault injection
  // calls, a few ms) never shifts a phase boundary relative to the metrics collector's phase plan.
  let offsetMs = 0;
  for (let pi = 0; pi < opts.phases.length && !signal.aborted; pi++) {
    const phase = opts.phases[pi]!;
    await opts.onPhaseStart?.(pi);
    let issued = 0;
    for (;;) {
      if (signal.aborted) break;
      const sincePhase = performance.now() - t0 - offsetMs;
      if (sincePhase >= phase.durationMs) break;
      const due = Math.floor((sincePhase / 1000) * phase.rps) - issued;
      for (let i = 0; i < due; i++) issue();
      issued += Math.max(0, due);
      await new Promise((r) => setTimeout(r, 5));
    }
    offsetMs += phase.durationMs;
  }
  // drain: wait for in-flight requests (bounded by client timeout) so nothing leaks into the next run
  const deadline = Promise.race([Promise.allSettled([...pending]), new Promise((r) => setTimeout(r, opts.clientTimeoutMs + 1000))]);
  await deadline;
}

/** Unmeasured requests that open connections and warm the JIT before a run (excluded from all metrics). */
export async function warmup(gatewayUrl: string, count: number, runTag: string): Promise<void> {
  const reqs: Promise<unknown>[] = [];
  for (let i = 0; i < count; i++) {
    reqs.push(
      fetch(`${gatewayUrl}/api/catalog/items/${(i % 20) + 1}`, { signal: AbortSignal.timeout(3000) })
        .then((r) => r.arrayBuffer())
        .catch(() => undefined),
    );
    if (i % 4 === 3) reqs.push(
      fetch(`${gatewayUrl}/api/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': `${runTag}-warm-${i}` },
        body: JSON.stringify({ itemId: (i % 20) + 1, qty: 1 }),
        signal: AbortSignal.timeout(3000),
      }).then((r) => r.arrayBuffer()).catch(() => undefined),
    );
  }
  await Promise.allSettled(reqs);
}
