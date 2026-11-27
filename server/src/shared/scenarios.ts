import type {
  ExperimentParams,
  LimitProfile,
  MechanismSettings,
  MetricDefinition,
  PoolConfig,
  ScenarioDef,
  ServiceName,
} from './types.js';

/**
 * Simulated capacity of each service at loadScale = 1.
 * A request occupies one slot for its whole lifetime (blocking worker model). Slots are bounded, so
 * latency faults and slow dependencies genuinely exhaust capacity and propagate upstream.
 */
export const DEFAULT_POOLS: Record<ServiceName, PoolConfig> = {
  gateway: { concurrency: 48, queueLimit: 300, serviceTimeMs: 1 },
  catalog: { concurrency: 4, queueLimit: 100, serviceTimeMs: 15 }, // ~266 req/s
  order: { concurrency: 24, queueLimit: 100, serviceTimeMs: 3 },
  payment: { concurrency: 4, queueLimit: 60, serviceTimeMs: 40 }, // ~100 req/s
};

const NO_RETRY = { enabled: false, maxRetries: 0, baseMs: 0, capMs: 0, jitter: 'none' as const, budgetRatio: null, retryAtGatewayOrder: false };

export const UNPROTECTED_BASE: MechanismSettings = {
  timeoutMs: 5000,
  orderRouteTimeoutMs: 6000,
  retries: { ...NO_RETRY },
  breaker: { enabled: false, failureRateThreshold: 0.5, minimumCalls: 10, windowSize: 20, openMs: 2000, halfOpenMaxCalls: 3 },
  bulkhead: { enabled: false, catalogMax: 24, orderMax: 12, paymentMax: 8 },
  rateLimit: { enabled: false, ratePerSec: 150, burst: 30 },
  fallback: { enabled: false },
};

export const PROTECTED_BASE: MechanismSettings = {
  timeoutMs: 400,
  orderRouteTimeoutMs: 1200,
  retries: { enabled: true, maxRetries: 2, baseMs: 50, capMs: 400, jitter: 'full', budgetRatio: 0.2, retryAtGatewayOrder: false },
  breaker: { enabled: true, failureRateThreshold: 0.5, minimumCalls: 10, windowSize: 20, openMs: 2000, halfOpenMaxCalls: 3 },
  bulkhead: { enabled: true, catalogMax: 24, orderMax: 12, paymentMax: 8 },
  rateLimit: { enabled: false, ratePerSec: 150, burst: 30 },
  fallback: { enabled: true },
};

function merge<T extends object>(base: T, over: Record<string, unknown>): T {
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over)) {
    const cur = out[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && cur && typeof cur === 'object') {
      out[k] = merge(cur as object, v as Record<string, unknown>);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out as T;
}
export const deepMerge = merge;

const baseParams: ExperimentParams = {
  baselineSec: 6,
  faultSec: 10,
  recoverySec: 8,
  baseRps: 40,
  faultRps: 40,
  orderRatio: 0.3,
  clientTimeoutMs: 2000,
  maxInFlight: 160,
  seed: 1337,
};

export const SCENARIOS: ScenarioDef[] = [
  {
    id: 'payment-outage',
    title: 'Downstream payment outage',
    summary: 'The payment service answers every request with HTTP 503 for the fault phase, then recovers.',
    hypothesis:
      'Without protection every order fails while the outage lasts. With a circuit breaker and a deferred-payment fallback the system should stop hammering payment and keep accepting orders (as degraded responses), while catalog reads are unaffected in both cases.',
    phaseNotes: {
      baseline: 'Healthy system, 40 req/s, 40% orders.',
      fault: 'Payment returns 503 for 100% of charge requests.',
      recovery: 'Payment is healthy again; we measure how long success rate takes to return.',
    },
    defaults: { ...baseParams, orderRatio: 0.4, fault: { errorRate: 1 } },
    faults: [{ service: 'payment', fault: { errorRate: 1, errorStatus: 503 } }],
    unprotected: { ...UNPROTECTED_BASE },
    protected: { ...PROTECTED_BASE },
    labels: { unprotected: 'Unprotected', protected: 'Protected' },
  },
  {
    id: 'catalog-latency',
    title: 'Catalog latency degradation',
    summary: 'Catalog requests take an extra 400 ms (+/-100 ms) while holding a worker slot, collapsing its capacity.',
    hypothesis:
      'Latency, not errors, is the dangerous failure: slow calls hold worker slots and queues grow. Short timeouts, a breaker and a stale-cache fallback should keep reads fast, at the cost of serving possibly stale data. Note: the protected timeout (250 ms) is below the minimum injected latency (300 ms), so every catalog call times out by design; strict success is therefore expected to fall to zero and the interesting question is what availability and latency the fallback buys.',
    phaseNotes: {
      baseline: 'Healthy system, 30 req/s, 20% orders (orders also read the catalog).',
      fault: 'Catalog adds 400 ms +/- 100 ms inside the request, so capacity drops to roughly 10 req/s.',
      recovery: 'Injected latency removed; queues must drain.',
    },
    defaults: { ...baseParams, baseRps: 30, faultRps: 30, orderRatio: 0.2, fault: { latencyMs: 400, latencyJitterMs: 100 } },
    faults: [{ service: 'catalog', fault: { latencyMs: 400, latencyJitterMs: 100 } }],
    unprotected: { ...UNPROTECTED_BASE },
    protected: { ...PROTECTED_BASE, timeoutMs: 250, orderRouteTimeoutMs: 900 },
    labels: { unprotected: 'Unprotected', protected: 'Protected' },
  },
  {
    id: 'traffic-surge',
    title: 'Sudden traffic surge',
    summary: 'Arrival rate jumps 8x for the fault phase and exceeds the catalog capacity (~266 req/s).',
    hypothesis:
      'Without load shedding queues build and latency rises for everyone. Token-bucket rate limiting should protect latency of admitted requests, but the shed requests are not successes, so goodput may not improve.',
    phaseNotes: {
      baseline: '40 req/s.',
      fault: 'Arrival rate jumps to 320 req/s (no component fault; pure overload).',
      recovery: 'Back to 40 req/s; queues must drain.',
    },
    defaults: { ...baseParams, faultRps: 320, orderRatio: 0.2, maxInFlight: 400 },
    faults: [],
    unprotected: { ...UNPROTECTED_BASE },
    protected: {
      ...PROTECTED_BASE,
      rateLimit: { enabled: true, ratePerSec: 200, burst: 40 },
      timeoutMs: 600,
      orderRouteTimeoutMs: 1500,
    },
    labels: { unprotected: 'Unprotected', protected: 'Protected (rate limit 200/s)' },
  },
  {
    id: 'cascading-timeouts',
    title: 'Cascading service timeouts',
    summary: 'Payment becomes extremely slow (3 s). Slow orders pile up in the order service and the gateway worker pool.',
    hypothesis:
      'Without isolation, slow orders occupy gateway workers until unrelated catalog reads starve. Timeouts, bulkheads and a breaker should keep catalog reads healthy.',
    phaseNotes: {
      baseline: 'Healthy system, 60 req/s, 40% orders.',
      fault: 'Payment adds 3000 ms latency to every charge.',
      recovery: 'Latency removed; thread pools must drain.',
    },
    defaults: { ...baseParams, baseRps: 60, faultRps: 60, orderRatio: 0.4, fault: { latencyMs: 3000, latencyJitterMs: 200 } },
    faults: [{ service: 'payment', fault: { latencyMs: 3000, latencyJitterMs: 200 } }],
    unprotected: { ...UNPROTECTED_BASE },
    protected: { ...PROTECTED_BASE, timeoutMs: 300, orderRouteTimeoutMs: 1000, bulkhead: { enabled: true, catalogMax: 30, orderMax: 10, paymentMax: 6 } },
    labels: { unprotected: 'Unprotected', protected: 'Protected' },
  },
  {
    id: 'crash-recovery',
    title: 'Service crash and recovery',
    summary: 'The payment process is killed (SIGKILL) at the start of the fault phase and restarted after a configurable downtime.',
    hypothesis:
      'A real process crash gives fast connection errors. A breaker should shed load while payment is down, but its open window may delay recovery slightly after restart: a trade-off the measurements should show.',
    phaseNotes: {
      baseline: 'Healthy system, 40 req/s, 40% orders.',
      fault: 'Payment process is killed; the supervisor restarts it after the downtime (default 8 s of the 10 s fault phase).',
      recovery: 'Payment is back; time until orders succeed again is measured.',
    },
    defaults: { ...baseParams, orderRatio: 0.4, crashDownMs: 8000 },
    faults: [],
    crash: { service: 'payment', downMs: 8000 },
    unprotected: { ...UNPROTECTED_BASE },
    protected: { ...PROTECTED_BASE },
    labels: { unprotected: 'Unprotected', protected: 'Protected' },
  },
  {
    id: 'retry-amplification',
    title: 'Retry amplification vs bounded retries',
    summary: 'Payment (capacity ~75 req/s) fails 50% of requests at random. Compares stacked naive retries with bounded, jittered, budgeted retries.',
    hypothesis:
      'Naive stacked retries multiply load on an already struggling service. Bounded retries with backoff, jitter and a retry budget should cap the amplification factor while keeping most of the success benefit.',
    phaseNotes: {
      baseline: 'Healthy system, 80 req/s, 60% orders.',
      fault: 'Payment fails 50% of requests with HTTP 503 after doing the work (failures burn capacity); capacity is ~75 attempts/s.',
      recovery: 'Fault removed.',
    },
    defaults: { ...baseParams, baseRps: 80, faultRps: 80, orderRatio: 0.6, fault: { errorRate: 0.5 } },
    faults: [{ service: 'payment', fault: { errorRate: 0.5, errorStatus: 503, errorAfterWork: true } }],
    pools: { payment: { concurrency: 3 } }, // ~75 req/s: naive retries (~1.9x load) exceed it, bounded retries do not
    unprotected: {
      ...UNPROTECTED_BASE,
      timeoutMs: 1000,
      orderRouteTimeoutMs: 4000,
      retries: { enabled: true, maxRetries: 4, baseMs: 0, capMs: 0, jitter: 'none', budgetRatio: null, retryAtGatewayOrder: true },
    },
    protected: {
      ...UNPROTECTED_BASE,
      timeoutMs: 1000,
      orderRouteTimeoutMs: 2500,
      retries: { enabled: true, maxRetries: 2, baseMs: 50, capMs: 400, jitter: 'full', budgetRatio: 0.2, retryAtGatewayOrder: false },
    },
    labels: { unprotected: 'Naive retries (4x, stacked, no backoff)', protected: 'Bounded retries (2x, backoff+jitter, 20% budget)' },
  },
];

export function getScenario(id: string): ScenarioDef | undefined {
  return SCENARIOS.find((s) => s.id === id);
}

// ---------------------------------------------------------------- limits

export const LOCAL_LIMITS: LimitProfile = {
  name: 'local',
  minPhaseSec: 2,
  maxPhaseSec: 60,
  maxRunSec: 150,
  maxExperimentSec: 900,
  maxRequestsPerRun: 60000,
  maxRps: 600,
  maxInFlight: 512,
  maxRepeats: 5,
  maxRetries: 5,
  minTimeoutMs: 50,
  maxTimeoutMs: 10000,
  maxCrashDownMs: 30000,
  maxStoredExperiments: 30,
  maxSseClients: 50,
  startsPerMinute: 30,
  maxRssMb: 2048,
  loadScale: 1,
  requireOwnerToken: false,
  globalControls: true,
};

export const PUBLIC_LIMITS: LimitProfile = {
  name: 'public',
  minPhaseSec: 2,
  maxPhaseSec: 15,
  maxRunSec: 36,
  maxExperimentSec: 90,
  maxRequestsPerRun: 2500,
  maxRps: 80,
  maxInFlight: 48,
  maxRepeats: 1,
  maxRetries: 4,
  minTimeoutMs: 100,
  maxTimeoutMs: 5000,
  maxCrashDownMs: 10000,
  maxStoredExperiments: 10,
  maxSseClients: 20,
  startsPerMinute: 6,
  maxRssMb: 450,
  loadScale: 0.25,
  requireOwnerToken: true,
  globalControls: false,
};

/** Return a copy of a scenario with rates, pools and capacities scaled for a limit profile. */
export function scaleScenario(def: ScenarioDef, scale: number): ScenarioDef {
  if (scale === 1) return structuredCloneSafe(def);
  const d = structuredCloneSafe(def);
  const r = (n: number, min = 1) => Math.max(min, Math.round(n * scale));
  d.defaults.baseRps = r(d.defaults.baseRps, 2);
  d.defaults.faultRps = r(d.defaults.faultRps, 2);
  d.defaults.maxInFlight = r(d.defaults.maxInFlight, 8);
  for (const m of [d.unprotected, d.protected]) {
    m.bulkhead.catalogMax = r(m.bulkhead.catalogMax, 2);
    m.bulkhead.orderMax = r(m.bulkhead.orderMax, 2);
    m.bulkhead.paymentMax = r(m.bulkhead.paymentMax, 2);
    m.rateLimit.ratePerSec = r(m.rateLimit.ratePerSec, 2);
    m.rateLimit.burst = r(m.rateLimit.burst, 2);
  }
  return d;
}

function structuredCloneSafe<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/** Pool settings for a scenario after applying scenario overrides and the load scale. */
export function resolvePools(def: ScenarioDef, scale: number): Record<ServiceName, PoolConfig> {
  const out = {} as Record<ServiceName, PoolConfig>;
  for (const name of Object.keys(DEFAULT_POOLS) as ServiceName[]) {
    const merged = { ...DEFAULT_POOLS[name], ...(def.pools?.[name] ?? {}) };
    out[name] = {
      concurrency: Math.max(1, Math.round(merged.concurrency * scale)),
      queueLimit: Math.max(4, Math.round(merged.queueLimit * scale)),
      serviceTimeMs: merged.serviceTimeMs,
    };
  }
  return out;
}

// ---------------------------------------------------------------- metric definitions

export const METRIC_DEFINITIONS: MetricDefinition[] = [
  { key: 'total', name: 'Total requests', definition: 'Requests issued by the workload generator during the measured window and answered, rejected, failed or timed out. Warm-up requests and requests the generator itself could not send (client_dropped) are excluded and reported separately.' },
  { key: 'success', name: 'Successful requests', definition: 'HTTP 2xx responses that were NOT served through a fallback. Degraded (fallback) responses, rejections and errors are never counted as successes.' },
  { key: 'degraded', name: 'Degraded responses', definition: 'HTTP 2xx/202 responses carrying the x-degraded header (stale cache served, or payment deferred). Counted separately: they keep the user-visible service up but are not full successes.' },
  { key: 'failed', name: 'Failed requests', definition: 'Non-2xx responses (other than 429, 504 and breaker/bulkhead rejections) and connection errors.' },
  { key: 'rps', name: 'Requests per second', definition: 'total / window duration in seconds. This is offered throughput including failures and rejections.' },
  { key: 'goodput', name: 'Goodput (successful req/s)', definition: 'success / window duration in seconds. The honest throughput number: rejected or degraded requests do not add to it.' },
  { key: 'p50', name: 'P50 / P95 / P99 latency', definition: 'Nearest-rank percentiles of client-observed latency (request send to full response body). Reported separately for successes, degraded responses, failures and rejections so a fast rejection never improves the success latency.' },
  { key: 'errorRate', name: 'Error rate', definition: '(failed + timeout) / total. Deliberate load shedding is NOT included here; it is reported as rejection rate.' },
  { key: 'timeoutRate', name: 'Timeout rate', definition: 'timeout / total. A timeout is a client deadline expiry or a gateway 504 (an upstream deadline enforced by the resilience layer).' },
  { key: 'rejectionRate', name: 'Rejection rate', definition: '(rate_limited + rejected) / total. Requests deliberately shed by the token bucket (429), circuit breaker (open) or bulkhead (full).' },
  { key: 'successRate', name: 'Success rate (strict)', definition: 'success / total. The primary comparison metric: it penalises errors, timeouts, rejections and degraded responses alike.' },
  { key: 'availability', name: 'Availability (user-visible)', definition: '(success + degraded) / total. Shows what fallbacks buy, but must always be read next to the strict success rate.' },
  { key: 'recovery', name: 'Recovery time', definition: 'Seconds from the end of the fault phase until two consecutive sliding 1-second windows (two 0.5 s buckets each) both contain requests and reach a strict success rate >= 90% of the baseline success rate. 0 if the first such window starts at the end of the fault (including when the system never degraded); null if it never happens within the recovery phase. Resolution: 0.5-1 s.' },
  { key: 'breaker', name: 'Circuit breaker transitions', definition: 'State changes (closed, open, half_open) recorded by the breakers inside the gateway and order service, with timestamps.' },
  { key: 'retries', name: 'Retry attempts', definition: 'Attempts beyond the first, summed over every downstream client in the gateway and order service.' },
  { key: 'amplification', name: 'Payment amplification', definition: 'Requests received by the payment service / POST /orders issued by the client. A value above 1 means retries multiplied downstream load.' },
  { key: 'inflight', name: 'Active / peak concurrency', definition: 'Client-side count of requests in flight; peak is the maximum over the run. Bounded by maxInFlight.' },
  { key: 'duplicates', name: 'Duplicate charges prevented', definition: 'Charge requests the payment service answered from its idempotency store instead of charging again.' },
];
