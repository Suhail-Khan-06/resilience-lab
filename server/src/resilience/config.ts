import type { DownstreamPolicy, MechanismSettings, ResilienceConfig } from '../shared/types.js';

/** Convert the user-facing mechanism toggles into the low-level policy pushed to the gateway and order service. */
export function buildResilienceConfig(m: MechanismSettings, seed: number): ResilienceConfig {
  const retry = m.retries.enabled
    ? { maxRetries: m.retries.maxRetries, baseMs: m.retries.baseMs, capMs: m.retries.capMs, jitter: m.retries.jitter, budgetRatio: m.retries.budgetRatio }
    : null;
  const breaker = m.breaker.enabled
    ? {
        windowSize: m.breaker.windowSize,
        minimumCalls: Math.min(m.breaker.minimumCalls, m.breaker.windowSize),
        failureRateThreshold: m.breaker.failureRateThreshold,
        openMs: m.breaker.openMs,
        halfOpenMaxCalls: m.breaker.halfOpenMaxCalls,
        halfOpenSuccessThreshold: Math.min(2, m.breaker.halfOpenMaxCalls),
      }
    : null;
  const bulkhead = (max: number) => (m.bulkhead.enabled ? { maxConcurrent: max, maxQueue: 0 } : null);
  const policy = (timeoutMs: number, r: typeof retry, bh: number | null): DownstreamPolicy => ({
    timeoutMs,
    retry: r,
    breaker,
    bulkhead: bh === null ? null : bulkhead(bh),
  });
  return {
    seed,
    rateLimit: m.rateLimit.enabled ? { capacity: m.rateLimit.burst, refillPerSec: m.rateLimit.ratePerSec } : null,
    gateway: {
      catalog: policy(m.timeoutMs, retry, m.bulkhead.catalogMax),
      order: policy(m.orderRouteTimeoutMs, m.retries.retryAtGatewayOrder ? retry : null, m.bulkhead.orderMax),
      staleCacheFallback: m.fallback.enabled,
    },
    order: {
      catalog: policy(m.timeoutMs, retry, null),
      payment: policy(m.timeoutMs, retry, m.bulkhead.paymentMax),
      deferPaymentFallback: m.fallback.enabled,
      staleCatalogFallback: m.fallback.enabled,
    },
  };
}

export const PASSTHROUGH_POLICY: DownstreamPolicy = { timeoutMs: 5000, retry: null, breaker: null, bulkhead: null };
