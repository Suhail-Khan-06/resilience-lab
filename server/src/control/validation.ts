import { z } from 'zod';
import { deepMerge, getScenario, scaleScenario } from '../shared/scenarios.js';
import type { ExperimentMode, ExperimentParams, LimitProfile, MechanismSettings, ScenarioDef } from '../shared/types.js';

export interface ResolvedExperiment {
  scenario: ScenarioDef;
  mode: ExperimentMode;
  params: ExperimentParams;
  repeats: number;
  unprotected: MechanismSettings;
  protected: MechanismSettings;
  /** Number of runs this experiment will execute. */
  runCount: number;
  /** Planned wall-clock budget including per-run setup overhead (s). */
  plannedSec: number;
}

/** Per-run setup overhead budget: reset, warm-up, drain, cleanup. */
export const RUN_OVERHEAD_SEC = 4;

const SCENARIO_IDS = ['payment-outage', 'catalog-latency', 'traffic-surge', 'cascading-timeouts', 'crash-recovery', 'retry-amplification'] as const;

function paramsSchema(p: LimitProfile) {
  const sec = z.number().int().min(p.minPhaseSec).max(p.maxPhaseSec);
  return z
    .object({
      baselineSec: sec,
      faultSec: sec,
      recoverySec: sec,
      baseRps: z.number().min(1).max(p.maxRps),
      faultRps: z.number().min(1).max(p.maxRps),
      orderRatio: z.number().min(0).max(1),
      clientTimeoutMs: z.number().int().min(p.minTimeoutMs).max(p.maxTimeoutMs),
      maxInFlight: z.number().int().min(1).max(p.maxInFlight),
      seed: z.number().int().min(0).max(2 ** 32 - 1),
      fault: z
        .object({
          latencyMs: z.number().min(0).max(10000),
          latencyJitterMs: z.number().min(0).max(5000),
          errorRate: z.number().min(0).max(1),
          timeoutRate: z.number().min(0).max(1),
        })
        .partial()
        .strict(),
      crashDownMs: z.number().int().min(0).max(p.maxCrashDownMs),
    })
    .partial()
    .strict();
}

function mechanismsSchema(p: LimitProfile) {
  const timeout = z.number().int().min(p.minTimeoutMs).max(p.maxTimeoutMs);
  return z
    .object({
      timeoutMs: timeout,
      orderRouteTimeoutMs: timeout,
      retries: z
        .object({
          enabled: z.boolean(),
          maxRetries: z.number().int().min(0).max(p.maxRetries),
          baseMs: z.number().min(0).max(5000),
          capMs: z.number().min(0).max(30000),
          jitter: z.enum(['full', 'none']),
          budgetRatio: z.number().min(0).max(1).nullable(),
          retryAtGatewayOrder: z.boolean(),
        })
        .partial()
        .strict(),
      breaker: z
        .object({
          enabled: z.boolean(),
          failureRateThreshold: z.number().gt(0).max(1),
          minimumCalls: z.number().int().min(1).max(200),
          windowSize: z.number().int().min(1).max(200),
          openMs: z.number().int().min(100).max(30000),
          halfOpenMaxCalls: z.number().int().min(1).max(20),
        })
        .partial()
        .strict(),
      bulkhead: z
        .object({
          enabled: z.boolean(),
          catalogMax: z.number().int().min(1).max(256),
          orderMax: z.number().int().min(1).max(256),
          paymentMax: z.number().int().min(1).max(256),
        })
        .partial()
        .strict(),
      rateLimit: z
        .object({ enabled: z.boolean(), ratePerSec: z.number().min(1).max(5000), burst: z.number().min(1).max(5000) })
        .partial()
        .strict(),
      fallback: z.object({ enabled: z.boolean() }).partial().strict(),
    })
    .partial()
    .strict();
}

function requestSchema(p: LimitProfile) {
  return z
    .object({
      scenarioId: z.enum(SCENARIO_IDS),
      mode: z.enum(['unprotected', 'protected', 'compare']),
      params: paramsSchema(p).optional(),
      mechanisms: mechanismsSchema(p).optional(),
      repeats: z.number().int().min(1).max(p.maxRepeats).optional(),
    })
    .strict();
}

export type ValidationResult = { ok: true; value: ResolvedExperiment } | { ok: false; errors: string[] };

/** Validate an experiment request against a limit profile and resolve it into concrete settings. */
export function resolveExperiment(raw: unknown, profile: LimitProfile): ValidationResult {
  const parsed = requestSchema(profile).safeParse(raw);
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`) };
  }
  const req = parsed.data;
  const base = getScenario(req.scenarioId);
  if (!base) return { ok: false, errors: [`scenarioId: unknown scenario ${req.scenarioId}`] };
  const scenario = scaleScenario(base, profile.loadScale);
  const params: ExperimentParams = {
    ...scenario.defaults,
    ...(req.params ?? {}),
    fault: { ...(scenario.defaults.fault ?? {}), ...(req.params?.fault ?? {}) },
  } as ExperimentParams;
  // never exceed the active profile even if scaled defaults would
  params.maxInFlight = Math.min(params.maxInFlight, profile.maxInFlight);
  const prot = deepMerge(scenario.protected, (req.mechanisms ?? {}) as Record<string, unknown>);
  const repeats = req.repeats ?? 1;
  const runCount = (req.mode === 'compare' ? 2 : 1) * repeats;
  const errors: string[] = [];

  const runSec = params.baselineSec + params.faultSec + params.recoverySec;
  const requests = Math.ceil(params.baseRps * params.baselineSec + params.faultRps * params.faultSec + params.baseRps * params.recoverySec);
  if (runSec > profile.maxRunSec) errors.push(`run duration ${runSec}s exceeds the ${profile.maxRunSec}s limit`);
  if (requests > profile.maxRequestsPerRun) errors.push(`planned ${requests} requests per run exceeds the ${profile.maxRequestsPerRun} limit`);
  const plannedSec = runCount * (runSec + RUN_OVERHEAD_SEC);
  if (plannedSec > profile.maxExperimentSec) errors.push(`experiment duration ~${plannedSec}s exceeds the ${profile.maxExperimentSec}s limit`);
  if (prot.breaker.minimumCalls > prot.breaker.windowSize) errors.push('mechanisms.breaker.minimumCalls must be <= windowSize');
  if (prot.retries.capMs > 0 && prot.retries.baseMs > prot.retries.capMs) errors.push('mechanisms.retries.baseMs must be <= capMs');
  const downMs = params.crashDownMs ?? scenario.crash?.downMs ?? 0;
  if (scenario.crash && downMs > params.faultSec * 1000) errors.push(`crashDownMs ${downMs} must not exceed the fault phase (${params.faultSec * 1000} ms)`);
  if (errors.length) return { ok: false, errors };

  return { ok: true, value: { scenario, mode: req.mode, params, repeats, unprotected: scenario.unprotected, protected: prot, runCount, plannedSec } };
}
