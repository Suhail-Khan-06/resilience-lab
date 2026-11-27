/**
 * Shared contract between the control plane (server) and the web UI.
 * This file is pure TypeScript: no Node or DOM imports, so both sides can use it.
 */

export type ServiceName = 'gateway' | 'catalog' | 'order' | 'payment';
export const SERVICE_NAMES: readonly ServiceName[] = ['gateway', 'catalog', 'order', 'payment'];

/** Directed dependency edges: caller -> callee. Used by the topology view and by tests. */
export const SERVICE_EDGES: ReadonlyArray<{ from: ServiceName; to: ServiceName }> = [
  { from: 'gateway', to: 'catalog' },
  { from: 'gateway', to: 'order' },
  { from: 'order', to: 'catalog' },
  { from: 'order', to: 'payment' },
];

export type Phase = 'baseline' | 'fault' | 'recovery';
export const PHASES: readonly Phase[] = ['baseline', 'fault', 'recovery'];

/**
 * Client-observed outcome of one request issued by the workload generator.
 *  success       2xx without degradation markers
 *  degraded      2xx/202 served through a fallback (header x-degraded)
 *  failed        non-2xx response or connection error that is not a timeout / deliberate rejection
 *  timeout       client deadline exceeded, or gateway answered 504 (upstream deadline exceeded)
 *  rate_limited  deliberately shed by the token bucket (429)
 *  rejected      deliberately shed by circuit breaker or bulkhead (x-rejected-by header)
 */
export type Outcome = 'success' | 'degraded' | 'failed' | 'timeout' | 'rate_limited' | 'rejected';
export const OUTCOMES: readonly Outcome[] = ['success', 'degraded', 'failed', 'timeout', 'rate_limited', 'rejected'];

// ---------------------------------------------------------------- fault + pool

export interface FaultConfig {
  /** Added latency per request (ms). */
  latencyMs: number;
  /** Uniform +/- jitter around latencyMs (ms). */
  latencyJitterMs: number;
  /** Probability [0,1] that a request is answered with errorStatus. */
  errorRate: number;
  errorStatus: number;
  /** Probability [0,1] that a request is accepted and then never answered (until hangMs or reset). */
  timeoutRate: number;
  /** Upper bound for a hung request (ms). */
  hangMs: number;
  /** If true an injected error is returned only after the normal service time (the failure burns capacity). */
  errorAfterWork: boolean;
}

export const NO_FAULT: FaultConfig = {
  latencyMs: 0,
  latencyJitterMs: 0,
  errorRate: 0,
  errorStatus: 503,
  timeoutRate: 0,
  hangMs: 15000,
  errorAfterWork: false,
};

/** Simulated capacity of a service: bounded worker slots + bounded queue + per-request service time. */
export interface PoolConfig {
  concurrency: number;
  queueLimit: number;
  serviceTimeMs: number;
}

// ---------------------------------------------------------------- resilience config

export interface RetryConfig {
  maxRetries: number;
  baseMs: number;
  capMs: number;
  jitter: 'full' | 'none';
  /** Retry budget: retries allowed as a fraction of first attempts (null = unlimited). */
  budgetRatio: number | null;
}

export interface BreakerConfig {
  windowSize: number;
  minimumCalls: number;
  failureRateThreshold: number;
  openMs: number;
  halfOpenMaxCalls: number;
  halfOpenSuccessThreshold: number;
}

export interface BulkheadConfig {
  maxConcurrent: number;
  maxQueue: number;
}

export interface RateLimitConfig {
  capacity: number;
  refillPerSec: number;
}

export interface DownstreamPolicy {
  timeoutMs: number;
  retry: RetryConfig | null;
  breaker: BreakerConfig | null;
  bulkhead: BulkheadConfig | null;
}

/** The low-level configuration pushed to the gateway and order service. */
export interface ResilienceConfig {
  rateLimit: RateLimitConfig | null;
  gateway: { catalog: DownstreamPolicy; order: DownstreamPolicy; staleCacheFallback: boolean };
  order: { catalog: DownstreamPolicy; payment: DownstreamPolicy; deferPaymentFallback: boolean; staleCatalogFallback: boolean };
  /** Seed for backoff jitter so retry timing is reproducible. */
  seed: number;
}

/** The user-facing mechanism toggles; converted to ResilienceConfig by the server. */
export interface MechanismSettings {
  /** Deadline for leaf calls (gateway->catalog, order->catalog, order->payment). */
  timeoutMs: number;
  /** Deadline for gateway->order (must cover the order service's own downstream calls). */
  orderRouteTimeoutMs: number;
  retries: {
    enabled: boolean;
    maxRetries: number;
    baseMs: number;
    capMs: number;
    jitter: 'full' | 'none';
    budgetRatio: number | null;
    /** Also retry at gateway->order. Stacks with order->payment retries (multiplicative amplification). */
    retryAtGatewayOrder: boolean;
  };
  breaker: {
    enabled: boolean;
    failureRateThreshold: number;
    minimumCalls: number;
    windowSize: number;
    openMs: number;
    halfOpenMaxCalls: number;
  };
  bulkhead: { enabled: boolean; catalogMax: number; orderMax: number; paymentMax: number };
  rateLimit: { enabled: boolean; ratePerSec: number; burst: number };
  fallback: { enabled: boolean };
}

// ---------------------------------------------------------------- scenarios + params

export type ScenarioId =
  | 'payment-outage'
  | 'catalog-latency'
  | 'traffic-surge'
  | 'cascading-timeouts'
  | 'crash-recovery'
  | 'retry-amplification';

export interface ScenarioFault {
  service: ServiceName;
  fault: Partial<FaultConfig>;
}

export interface ScenarioDef {
  id: ScenarioId;
  title: string;
  summary: string;
  hypothesis: string;
  /** What each phase does, for display in the lab and the docs. */
  phaseNotes: { baseline: string; fault: string; recovery: string };
  defaults: ExperimentParams;
  faults: ScenarioFault[];
  crash?: { service: ServiceName; downMs: number };
  pools?: Partial<Record<ServiceName, Partial<PoolConfig>>>;
  unprotected: MechanismSettings;
  protected: MechanismSettings;
  /** Labels for the two configurations (the retry scenario compares naive vs bounded retries). */
  labels: { unprotected: string; protected: string };
}

export interface ExperimentParams {
  baselineSec: number;
  faultSec: number;
  recoverySec: number;
  baseRps: number;
  /** Arrival rate during the fault phase (a surge scenario raises this above baseRps). */
  faultRps: number;
  /** Fraction of requests that are POST /orders (the rest are GET catalog reads). */
  orderRatio: number;
  clientTimeoutMs: number;
  maxInFlight: number;
  seed: number;
  fault?: Partial<Pick<FaultConfig, 'latencyMs' | 'latencyJitterMs' | 'errorRate' | 'timeoutRate'>>;
  crashDownMs?: number;
}

export type ExperimentMode = 'unprotected' | 'protected' | 'compare';

export interface ExperimentRequest {
  scenarioId: ScenarioId;
  mode: ExperimentMode;
  params?: Partial<ExperimentParams>;
  /** Overrides applied on top of the scenario's protected preset (partial, deep-merged). */
  mechanisms?: DeepPartial<MechanismSettings>;
  /** Number of repeated trials per configuration. */
  repeats?: number;
}

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

// ---------------------------------------------------------------- limits

export interface LimitProfile {
  name: 'local' | 'public';
  maxPhaseSec: number;
  minPhaseSec: number;
  maxRunSec: number;
  maxExperimentSec: number;
  maxRequestsPerRun: number;
  maxRps: number;
  maxInFlight: number;
  maxRepeats: number;
  maxRetries: number;
  minTimeoutMs: number;
  maxTimeoutMs: number;
  maxCrashDownMs: number;
  maxStoredExperiments: number;
  maxSseClients: number;
  /** Experiment starts allowed per client per minute. */
  startsPerMinute: number;
  /** Refuse new experiments / abort a running one when total RSS (control plane + child services, Linux) exceeds this (MB). */
  maxRssMb: number;
  /** Multiplier applied to scenario default rates and simulated service capacity. */
  loadScale: number;
  /** Cancelling an experiment requires the capability token returned when it was started. */
  requireOwnerToken: boolean;
  /** Global reset and manual service restart are available to every visitor (local) or only to the operator (public). */
  globalControls: boolean;
}

// ---------------------------------------------------------------- metrics + results

export interface LatencyStats {
  count: number;
  mean: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

export type OutcomeCounts = Record<Outcome, number>;

export interface WindowStats {
  durationSec: number;
  total: number;
  counts: OutcomeCounts;
  /** total / durationSec */
  rps: number;
  /** strict successes / durationSec (degraded, failed and rejected excluded) */
  goodputRps: number;
  /** success / total */
  successRate: number | null;
  /** (success + degraded) / total */
  availability: number | null;
  /** (failed + timeout) / total */
  errorRate: number | null;
  /** timeout / total */
  timeoutRate: number | null;
  /** (rate_limited + rejected) / total */
  rejectionRate: number | null;
  latency: { success: LatencyStats; degraded: LatencyStats; failure: LatencyStats; rejected: LatencyStats };
}

export interface TimelinePoint {
  /** Seconds since measurement start (bucket start). */
  t: number;
  phase: Phase;
  total: number;
  success: number;
  degraded: number;
  failed: number;
  timeout: number;
  rate_limited: number;
  rejected: number;
  rps: number;
  p50Success: number | null;
  p95Success: number | null;
  inFlightMax: number;
}

export type TimelineEventKind =
  | 'phase_start'
  | 'fault_applied'
  | 'fault_cleared'
  | 'service_crashed'
  | 'service_restarted'
  | 'service_health'
  | 'breaker_transition'
  | 'cancelled'
  | 'failed'
  | 'completed'
  | 'info';

export interface TimelineEvent {
  /** Seconds since measurement start. */
  t: number;
  kind: TimelineEventKind;
  message: string;
  service?: ServiceName | string;
  phase?: Phase;
}

export type BreakerState = 'closed' | 'open' | 'half_open';

export interface BreakerTransition {
  /** Seconds since measurement start (filled by the control plane). */
  t: number;
  service: ServiceName;
  /** Downstream the breaker protects, e.g. "payment". */
  target: string;
  from: BreakerState;
  to: BreakerState;
  reason: string;
}

/** Counters reported by a service since its last reset. */
export interface ServiceCounters {
  received: number;
  /** HTTP responses sent by status class. */
  s2xx: number;
  s4xx: number;
  s5xx: number;
  faultErrors: number;
  faultHangs: number;
  faultLatencyInjected: number;
  overloadRejections: number;
  maxInFlight: number;
  maxQueueDepth: number;
  /** Per-downstream client counters (gateway and order only). */
  downstream?: Record<string, DownstreamCounters>;
  rateLimited?: number;
  staleCacheServed?: number;
  paymentDeferred?: number;
  /** Payment only. */
  chargesCommitted?: number;
  idempotentReplays?: number;
  /** Order only. */
  ordersCreated?: number;
  orderReplays?: number;
}

export interface DownstreamCounters {
  calls: number;
  attempts: number;
  retries: number;
  retriesDeniedByBudget: number;
  timeouts: number;
  connectErrors: number;
  httpErrors: number;
  breakerRejections: number;
  bulkheadRejections: number;
  successes: number;
}

export interface ServiceHealth {
  name: ServiceName;
  /** Result of the latest GET /health probe. */
  status: 'up' | 'down' | 'unknown';
  latencyMs: number | null;
  pid: number | null;
  url: string | null;
  startedAt: number | null;
  restarts: number;
  /** Fault configuration currently active on the service (from the admin API). */
  fault: FaultConfig | null;
  inFlight: number | null;
  queueDepth: number | null;
  breakers: Record<string, BreakerState>;
  lastChange: number;
}

export interface RunResult {
  runId: string;
  label: 'unprotected' | 'protected';
  repeatIndex: number;
  mechanisms: MechanismSettings;
  startedAt: string;
  durationSec: number;
  status: 'completed' | 'cancelled' | 'failed';
  error?: string;
  overall: WindowStats;
  phases: Record<Phase, WindowStats>;
  timeline: TimelinePoint[];
  events: TimelineEvent[];
  /** Seconds from fault removal until success rate recovers; null if it never did. */
  recoveryTimeSec: number | null;
  recoveryNote: string;
  peakConcurrency: number;
  clientDropped: number;
  warmupRequests: number;
  breakerTransitions: BreakerTransition[];
  serviceCounters: Partial<Record<ServiceName, ServiceCounters>>;
  /** Fault-phase breakdown by request type: catalog reads versus POST /orders. */
  faultByKind: Record<'catalog' | 'order', KindStats>;
  /** Total retry attempts across gateway and order service (all downstreams). */
  retryAttempts: number;
  rateLimitedByGateway: number;
  breakerRejections: number;
  bulkheadRejections: number;
  /** Requests received by payment / POST /orders issued by the client (null if no orders). */
  paymentAmplification: number | null;
  duplicateChargesPrevented: number;
}

export interface KindStats {
  total: number;
  successRate: number | null;
  availability: number | null;
  p95Success: number | null;
}

export interface MetricSummary {
  /** Median over trials. For recovery time, trials that never recovered count as +infinity (worst). */
  median: number | null;
  /** True when the median itself is "never recovered" (more than half of the trials never recovered). */
  neverRecovered?: boolean;
  min: number | null;
  max: number | null;
  values: Array<number | null>;
}

export interface MetricComparison {
  key: string;
  label: string;
  unit: string;
  phase: Phase | 'overall' | 'run';
  higherIsBetter: boolean | null;
  unprotected: MetricSummary;
  protected: MetricSummary;
  deltaAbs: number | null;
  deltaPct: number | null;
  /** inconclusive: medians differ beyond tolerance but the min-max ranges of the trials overlap. */
  verdict: 'better' | 'worse' | 'similar' | 'inconclusive' | 'n/a';
}

export interface Comparison {
  labels: { unprotected: string; protected: string };
  trials: number;
  metrics: MetricComparison[];
  conclusions: string[];
  tradeoffs: string[];
  caveats: string[];
}

export interface EnvironmentInfo {
  node: string;
  platform: string;
  arch: string;
  cpuModel: string;
  cpuCount: number;
  totalMemMb: number;
  deployment: 'process' | 'remote';
  profile: 'local' | 'public';
  startedAt: string;
}

export interface ExperimentResult {
  id: string;
  scenarioId: ScenarioId;
  scenarioTitle: string;
  mode: ExperimentMode;
  createdAt: string;
  finishedAt: string | null;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  error?: string;
  params: ExperimentParams;
  repeats: number;
  environment: EnvironmentInfo;
  runs: RunResult[];
  comparison: Comparison | null;
  limitations: string[];
}

export interface ExperimentSummary {
  id: string;
  scenarioId: ScenarioId;
  scenarioTitle: string;
  mode: ExperimentMode;
  createdAt: string;
  finishedAt: string | null;
  status: ExperimentResult['status'];
  runs: number;
  headline: string | null;
}

// ---------------------------------------------------------------- streaming

export interface TickMessage {
  experimentId: string;
  runId: string;
  label: 'unprotected' | 'protected';
  repeatIndex: number;
  phase: Phase;
  /** Seconds since measurement start of the current run. */
  t: number;
  inFlight: number;
  point: TimelinePoint;
}

export interface ProgressMessage {
  experimentId: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  stage: string;
  runIndex: number;
  runCount: number;
  label: 'unprotected' | 'protected' | null;
  phase: Phase | null;
  elapsedSec: number;
  totalSec: number;
}

export type StreamEvent =
  | { type: 'hello'; serverTime: number }
  | { type: 'progress'; data: ProgressMessage }
  | { type: 'tick'; data: TickMessage }
  | { type: 'event'; data: TimelineEvent & { experimentId: string; runId: string } }
  | { type: 'health'; data: ServiceHealth[] }
  | { type: 'experiment_done'; data: ExperimentSummary };

export interface TopologyResponse {
  services: ServiceHealth[];
  edges: Array<{ from: ServiceName; to: ServiceName }>;
  deployment: 'process' | 'remote';
}

export interface AppConfig {
  profile: LimitProfile;
  deployment: 'process' | 'remote';
  version: string;
  scenarios: ScenarioDef[];
  metricDefinitions: MetricDefinition[];
}

export interface MetricDefinition {
  key: string;
  name: string;
  definition: string;
}

export interface ApiError {
  error: string;
  details?: string[];
}
