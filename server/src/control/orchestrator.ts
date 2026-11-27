import os from 'node:os';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { buildResilienceConfig } from '../resilience/config.js';
import { deriveSeed } from '../resilience/rng.js';
import { resolvePools } from '../shared/scenarios.js';
import {
  SERVICE_NAMES,
  type BreakerTransition,
  type EnvironmentInfo,
  type ExperimentRequest,
  type ExperimentResult,
  type LimitProfile,
  type MechanismSettings,
  type Phase,
  type RunResult,
  type ServiceCounters,
  type ServiceName,
  type StreamEvent,
  type TimelineEvent,
  type TimelineEventKind,
} from '../shared/types.js';
import { buildComparison } from './comparison.js';
import { runLoad, warmup } from './loadGenerator.js';
import { MetricsCollector, phaseAt, windowStats, type PhasePlan } from './metrics.js';
import type { ServiceManager } from './serviceManager.js';
import { ExperimentStore, summarize } from './store.js';
import { resolveExperiment, type ResolvedExperiment } from './validation.js';

const WARMUP_REQUESTS = 20;
const TICK_MS = 500;

/** `ownerToken` is a capability: whoever holds it may cancel this experiment. It is returned once and never stored in clear. */
export type StartResult = { ok: true; id: string; ownerToken: string } | { ok: false; status: number; errors: string[] };

interface Active {
  id: string;
  abort: AbortController;
  result: ExperimentResult;
  done: Promise<void>;
}

export function collectEnvironment(profile: LimitProfile, deployment: 'process' | 'remote'): EnvironmentInfo {
  const cpus = os.cpus();
  return {
    node: process.version,
    platform: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    cpuModel: cpus[0]?.model ?? 'unknown',
    cpuCount: cpus.length,
    totalMemMb: Math.round(os.totalmem() / 1048576),
    deployment,
    profile: profile.name,
    startedAt: new Date().toISOString(),
  };
}

function staticLimitations(profile: LimitProfile, mode: 'process' | 'remote'): string[] {
  const l = [
    'All services run on one host and talk over loopback/bridge networking: there is no real network latency, packet loss or bandwidth limit.',
    'Services are simulated (in-memory state, modelled service times and finite worker pools). The faults are injected for real at the HTTP layer, but the service behaviour itself is a model.',
    'The load generator runs inside the control-plane process and shares CPU with the services it measures.',
    'Latency percentiles are nearest-rank on raw per-request samples with ~1 ms timer resolution; timelines and recovery time use 0.5 s buckets (recovery resolution 0.5-1 s).',
    'Cancelling or timing out a client request does not cancel work already in flight upstream (no deadline propagation).',
  ];
  if (profile.name === 'public') l.push('Public profile: rates and simulated capacities are scaled by 0.25 and the host has a fraction of a CPU, so results are not comparable with local runs.');
  if (mode === 'process') l.push('Process mode: services are child processes of one control plane sharing the same kernel scheduler; Docker Compose mode isolates them in containers.');
  return l;
}

/** Runs experiments: reset -> configure -> warm up -> baseline/fault/recovery -> collect -> clean up. */
export class Orchestrator {
  readonly store: ExperimentStore;
  private active: Active | null = null;
  private readonly ownerHashes = new Map<string, Buffer>(); // experiment id -> sha256(ownerToken); removed when the experiment ends
  private readonly listeners = new Set<(e: StreamEvent) => void>();

  constructor(
    readonly manager: ServiceManager,
    readonly profile: LimitProfile,
    readonly env: EnvironmentInfo,
  ) {
    this.store = new ExperimentStore(profile.maxStoredExperiments);
  }

  subscribe(fn: (e: StreamEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(e: StreamEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        /* a broken listener must not break an experiment */
      }
    }
  }

  /** RSS of the control plane plus the child processes it owns (MB). */
  totalRssMb(): number {
    return process.memoryUsage().rss / 1048576 + this.manager.childrenRssMb();
  }

  get activeId(): string | null {
    return this.active?.id ?? null;
  }

  start(raw: ExperimentRequest | unknown): StartResult {
    if (this.active) return { ok: false, status: 409, errors: ['an experiment is already running; cancel it or wait for it to finish'] };
    const rssMb = this.totalRssMb();
    if (rssMb > this.profile.maxRssMb) return { ok: false, status: 503, errors: [`memory in use (${rssMb.toFixed(0)} MB across the control plane and services) exceeds the ${this.profile.maxRssMb} MB limit`] };
    const v = resolveExperiment(raw, this.profile);
    if (!v.ok) return { ok: false, status: 400, errors: v.errors };
    const exp = v.value;
    const id = `exp-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const result: ExperimentResult = {
      id,
      scenarioId: exp.scenario.id,
      scenarioTitle: exp.scenario.title,
      mode: exp.mode,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      status: 'running',
      params: exp.params,
      repeats: exp.repeats,
      environment: this.env,
      runs: [],
      comparison: null,
      limitations: staticLimitations(this.profile, this.manager.mode),
    };
    this.store.add(result);
    const abort = new AbortController();
    const done = this.execute(exp, result, abort);
    const ownerToken = randomBytes(24).toString('base64url');
    this.ownerHashes.set(id, createHash('sha256').update(ownerToken).digest());
    void done.finally(() => this.ownerHashes.delete(id));
    this.active = { id, abort, result, done };
    return { ok: true, id, ownerToken };
  }

  /** Constant-time check of an ownership capability. False for unknown/finished experiments and missing tokens. */
  verifyOwner(id: string, token: string | undefined): boolean {
    const expected = this.ownerHashes.get(id);
    if (!expected || !token) return false;
    const given = createHash('sha256').update(token).digest();
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /** Number of stream listeners currently subscribed (diagnostics and tests). */
  get listenerCount(): number {
    return this.listeners.size;
  }

  cancel(id: string): boolean {
    if (!this.active || this.active.id !== id) return false;
    this.active.abort.abort(new Error('cancelled by user'));
    return true;
  }

  /** Resolves when the given experiment (or the active one) has fully finished and cleaned up. */
  async wait(id?: string): Promise<void> {
    if (this.active && (!id || this.active.id === id)) await this.active.done;
  }

  /** Cancel anything running, clear all faults, bring every service up. */
  async resetAll(): Promise<void> {
    if (this.active) {
      this.active.abort.abort(new Error('reset requested'));
      await this.active.done;
    }
    await this.cleanup();
  }

  // ------------------------------------------------------------------ execution

  private async execute(exp: ResolvedExperiment, result: ExperimentResult, abort: AbortController): Promise<void> {
    const startedAt = performance.now();
    const order: Array<{ label: 'unprotected' | 'protected'; repeat: number }> = [];
    for (let r = 0; r < exp.repeats; r++) {
      const pair: Array<'unprotected' | 'protected'> = exp.mode === 'compare' ? (r % 2 === 0 ? ['unprotected', 'protected'] : ['protected', 'unprotected']) : [exp.mode];
      for (const label of pair) order.push({ label, repeat: r });
    }
    // The status becomes final only AFTER cleanup, so "completed/cancelled" always means services are restored.
    let finalStatus: ExperimentResult['status'] = 'completed';
    try {
      for (let i = 0; i < order.length && !abort.signal.aborted; i++) {
        const o = order[i]!;
        const settings = o.label === 'protected' ? exp.protected : exp.unprotected;
        const run = await this.executeRun(exp, result, abort, i, order.length, o.label, o.repeat, settings, startedAt);
        result.runs.push(run);
        if (run.status === 'failed') {
          finalStatus = 'failed';
          result.error = run.error;
          break;
        }
        if (run.status === 'cancelled') break;
      }
      if (finalStatus !== 'failed') finalStatus = abort.signal.aborted ? 'cancelled' : 'completed';
    } catch (e) {
      finalStatus = 'failed';
      result.error = (e as Error).message;
    } finally {
      try {
        await this.cleanup();
      } catch (e) {
        finalStatus = 'failed';
        result.error = `${result.error ?? ''} cleanup error: ${(e as Error).message}`.trim();
      }
      result.status = finalStatus;
      result.finishedAt = new Date().toISOString();
      result.comparison = buildComparison({ runs: result.runs, labels: exp.scenario.labels });
      this.active = null;
      this.emit({ type: 'progress', data: { experimentId: result.id, status: result.status, stage: result.status, runIndex: result.runs.length, runCount: order.length, label: null, phase: null, elapsedSec: (performance.now() - startedAt) / 1000, totalSec: exp.plannedSec } });
      this.emit({ type: 'experiment_done', data: summarize(result) });
    }
  }

  private async executeRun(
    exp: ResolvedExperiment,
    result: ExperimentResult,
    abort: AbortController,
    runIndex: number,
    runCount: number,
    label: 'unprotected' | 'protected',
    repeat: number,
    settings: MechanismSettings,
    experimentStart: number,
  ): Promise<RunResult> {
    const signal = abort.signal;
    const runId = `${result.id}-${label}-${repeat}`;
    const seed = exp.params.seed + repeat;
    const p = exp.params;
    const plan: PhasePlan = { baselineMs: p.baselineSec * 1000, faultMs: p.faultSec * 1000, recoveryMs: p.recoverySec * 1000 };
    const runSec = p.baselineSec + p.faultSec + p.recoverySec;
    const collector = new MetricsCollector(plan);
    const events: TimelineEvent[] = [];
    const transitions: BreakerTransition[] = [];
    const startedIso = new Date().toISOString();
    let t0 = performance.now();
    let wall0 = Date.now();
    let measuring = false;
    let timedOut = false;
    let memoryAbort = false;

    const progress = (stage: string, phase: Phase | null) =>
      this.emit({
        type: 'progress',
        data: { experimentId: result.id, status: 'running', stage, runIndex, runCount, label, phase, elapsedSec: (performance.now() - experimentStart) / 1000, totalSec: exp.plannedSec },
      });
    const ev = (kind: TimelineEventKind, message: string, extra: { service?: string; phase?: Phase } = {}) => {
      const e: TimelineEvent = { t: measuring ? (performance.now() - t0) / 1000 : 0, kind, message, ...extra };
      events.push(e);
      this.emit({ type: 'event', data: { ...e, experimentId: result.id, runId } });
    };

    const onCrashed = (name: ServiceName, msg: string) => measuring && ev('service_crashed', `${name} process went down (${msg})`, { service: name });
    const onRestarted = (name: ServiceName) => measuring && ev('service_restarted', `${name} restarted and answers /health`, { service: name });
    const onHealth = (h: { name: ServiceName; status: string }) => measuring && ev('service_health', `health monitor: ${h.name} is ${h.status}`, { service: h.name });
    this.manager.on('crashed', onCrashed);
    this.manager.on('restarted', onRestarted);
    this.manager.on('health', onHealth);

    const watchdog = setTimeout(() => {
      timedOut = true;
      abort.abort(new Error('run exceeded its time budget'));
    }, (runSec + 25) * 1000);

    const pools = resolvePools(exp.scenario, this.profile.loadScale);
    const rc = buildResilienceConfig(settings, seed);
    const gatewayUrl = this.manager.url('gateway');
    const resetAll = () =>
      Promise.all(
        SERVICE_NAMES.map((n) =>
          this.manager.admin(n, 'POST', '/reset', { seed: deriveSeed(seed, n), pool: pools[n], ...(n === 'gateway' || n === 'order' ? { resilience: rc } : {}) }),
        ),
      );

    const preCrash: Partial<Record<ServiceName, ServiceCounters>> = {};
    let breakerSeq: Record<string, number> = { gateway: 0, order: 0 };
    let polling = false;
    const pollBreakers = async () => {
      if (polling) return;
      polling = true;
      try {
        for (const svc of ['gateway', 'order'] as const) {
          const r = await this.manager.admin<{ events: Array<{ seq: number; ts: number; target: string; from: BreakerTransition['from']; to: BreakerTransition['to']; reason: string }>; lastSeq: number }>(svc, 'GET', `/events?since=${breakerSeq[svc]}`, undefined, 1000).catch(() => null);
          if (!r) continue;
          breakerSeq[svc] = r.lastSeq;
          for (const b of r.events) {
            const t = Math.max(0, (b.ts - wall0) / 1000);
            transitions.push({ t, service: svc, target: b.target, from: b.from, to: b.to, reason: b.reason });
            const e: TimelineEvent = { t, kind: 'breaker_transition', message: `${svc} -> ${b.target} breaker ${b.from} -> ${b.to} (${b.reason})`, service: svc };
            events.push(e);
            this.emit({ type: 'event', data: { ...e, experimentId: result.id, runId } });
          }
        }
      } finally {
        polling = false;
      }
    };

    let tickTimer: NodeJS.Timeout | null = null;
    try {
      progress('preparing services', null);
      this.manager.setMonitorInterval(500);
      await this.manager.ensureAllUp();
      await this.manager.clearFaults();
      await this.waitQuiescent(signal); // slow requests from the previous run must not occupy worker slots in this one
      await resetAll();
      if (signal.aborted) throw signal.reason;
      progress('warming up', null);
      await warmup(gatewayUrl, WARMUP_REQUESTS, runId);
      await resetAll(); // second reset: clears warm-up counters, caches and breaker state, keeps warm connections
      if (signal.aborted) throw signal.reason;

      // ---------------------------------------------------------------- measured window
      breakerSeq = { gateway: 0, order: 0 };
      t0 = performance.now();
      wall0 = Date.now();
      measuring = true;
      ev('info', `run started: ${label}, seed ${seed}`);

      tickTimer = setInterval(() => {
        const tMs = performance.now() - t0;
        const phase = phaseAt(tMs, plan);
        const point = collector.drainInterval(Math.max(0, tMs / 1000 - TICK_MS / 1000), TICK_MS / 1000, phase);
        this.emit({ type: 'tick', data: { experimentId: result.id, runId, label, repeatIndex: repeat, phase, t: tMs / 1000, inFlight: collector.active, point } });
        progress('running', phase);
        void pollBreakers();
        if (this.totalRssMb() > this.profile.maxRssMb) {
          memoryAbort = true;
          abort.abort(new Error('memory limit exceeded'));
        }
      }, TICK_MS);

      const phaseFaults = exp.scenario.faults.map((f, i) => ({ service: f.service, fault: { ...f.fault, ...(i === 0 ? (p.fault ?? {}) : {}) } }));
      const downMs = p.crashDownMs ?? exp.scenario.crash?.downMs ?? 0;

      await runLoad({
        gatewayUrl,
        phases: [
          { durationMs: plan.baselineMs, rps: p.baseRps },
          { durationMs: plan.faultMs, rps: p.faultRps },
          { durationMs: plan.recoveryMs, rps: p.baseRps },
        ],
        orderRatio: p.orderRatio,
        clientTimeoutMs: p.clientTimeoutMs,
        maxInFlight: p.maxInFlight,
        seed,
        collector,
        signal,
        runTag: runId,
        t0,
        onPhaseStart: async (i) => {
          if (i === 0) return void ev('phase_start', 'Baseline phase: healthy system', { phase: 'baseline' });
          if (i === 1) {
            ev('phase_start', 'Fault phase begins', { phase: 'fault' });
            for (const f of phaseFaults) {
              await this.manager.admin(f.service, 'POST', '/fault', f.fault);
              ev('fault_applied', `fault injected into ${f.service}: ${describeFault(f.fault)}`, { service: f.service, phase: 'fault' });
            }
            if (exp.scenario.crash) {
              const svc = exp.scenario.crash.service;
              ev('fault_applied', `killing ${svc} (SIGKILL); supervisor restarts it after ${downMs} ms`, { service: svc, phase: 'fault' });
              const snap = await this.manager.admin<{ counters: ServiceCounters }>(svc, 'GET', '/state', undefined, 1000).catch(() => null);
              if (snap) preCrash[svc] = snap.counters; // counters die with the process
              await this.manager.crash(svc, downMs);
            }
            return;
          }
          ev('phase_start', 'Recovery phase: faults removed', { phase: 'recovery' });
          await this.manager.clearFaults();
          if (phaseFaults.length) ev('fault_cleared', 'all injected faults cleared', { phase: 'recovery' });
          if (exp.scenario.crash) {
            const svc = exp.scenario.crash.service;
            void this.manager.ensureUp(svc).catch(() => undefined); // make sure it is back if its restart timer has not fired
          }
        },
      });

      clearInterval(tickTimer);
      tickTimer = null;
      const wasAborted = signal.aborted;
      const finalPoint = collector.drainInterval(Math.max(0, (performance.now() - t0) / 1000 - TICK_MS / 1000), TICK_MS / 1000, 'recovery');
      void finalPoint;
      await pollBreakers();
      const counters: Partial<Record<ServiceName, ServiceCounters>> = {};
      await Promise.all(
        SERVICE_NAMES.map(async (n) => {
          const s = await this.manager.admin<{ counters: ServiceCounters }>(n, 'GET', '/state', undefined, 2000).catch(() => null);
          if (s) counters[n] = preCrash[n] ? mergeCounters(preCrash[n]!, s.counters) : s.counters;
        }),
      );

      const run = this.buildRunResult({ runId, label, repeat, settings, startedIso, runSec, plan, collector, events, transitions, counters });
      if (wasAborted) {
        run.status = timedOut || memoryAbort ? 'failed' : 'cancelled';
        run.error = timedOut ? 'run exceeded its time budget' : memoryAbort ? 'memory limit exceeded' : undefined;
        ev('cancelled', run.status === 'cancelled' ? 'run cancelled; partial results kept' : `run aborted: ${run.error}`);
        run.events = events;
      } else {
        ev('completed', 'run completed');
        run.events = events;
      }
      measuring = false;
      return run;
    } catch (e) {
      if (tickTimer) clearInterval(tickTimer);
      measuring = false;
      const cancelled = signal.aborted && !timedOut && !memoryAbort;
      const run = this.buildRunResult({ runId, label, repeat, settings, startedIso, runSec, plan, collector, events, transitions, counters: {} });
      run.status = cancelled ? 'cancelled' : 'failed';
      run.error = cancelled ? undefined : (e as Error).message;
      return run;
    } finally {
      clearTimeout(watchdog);
      if (tickTimer) clearInterval(tickTimer);
      this.manager.off('crashed', onCrashed);
      this.manager.off('restarted', onRestarted);
      this.manager.off('health', onHealth);
    }
  }

  private buildRunResult(a: {
    runId: string;
    label: 'unprotected' | 'protected';
    repeat: number;
    settings: MechanismSettings;
    startedIso: string;
    runSec: number;
    plan: PhasePlan;
    collector: MetricsCollector;
    events: TimelineEvent[];
    transitions: BreakerTransition[];
    counters: Partial<Record<ServiceName, ServiceCounters>>;
  }): RunResult {
    const { collector, counters } = a;
    const rec = collector.recovery();
    const sumDown = (key: keyof NonNullable<ServiceCounters['downstream']>[string]): number => {
      let n = 0;
      for (const svc of ['gateway', 'order'] as const) {
        for (const d of Object.values(counters[svc]?.downstream ?? {})) n += d[key];
      }
      return n;
    };
    const orderRequests = collector.samples.filter((s) => s.kind === 'order').length;
    const paymentReceived = counters.payment?.received ?? null;
    return {
      runId: a.runId,
      label: a.label,
      repeatIndex: a.repeat,
      mechanisms: a.settings,
      startedAt: a.startedIso,
      durationSec: a.runSec,
      status: 'completed',
      overall: collector.overallStats(),
      phases: { baseline: collector.phaseStats('baseline'), fault: collector.phaseStats('fault'), recovery: collector.phaseStats('recovery') },
      timeline: collector.timeline(),
      events: a.events,
      recoveryTimeSec: rec.seconds,
      recoveryNote: rec.note,
      peakConcurrency: collector.peakInFlight,
      clientDropped: collector.clientDropped,
      warmupRequests: WARMUP_REQUESTS,
      breakerTransitions: a.transitions,
      serviceCounters: counters,
      faultByKind: collector.faultByKind(),
      retryAttempts: sumDown('retries'),
      rateLimitedByGateway: counters.gateway?.rateLimited ?? 0,
      breakerRejections: sumDown('breakerRejections'),
      bulkheadRejections: sumDown('bulkheadRejections'),
      paymentAmplification: orderRequests > 0 && paymentReceived !== null ? paymentReceived / orderRequests : null,
      duplicateChargesPrevented: counters.payment?.idempotentReplays ?? 0,
    };
  }

  /** Wait (bounded) until no service has requests in flight or queued. */
  private async waitQuiescent(signal: AbortSignal, maxMs = 10_000): Promise<void> {
    const deadline = Date.now() + maxMs;
    while (!signal.aborted && Date.now() < deadline) {
      const states = await Promise.all(SERVICE_NAMES.map((n) => this.manager.admin<{ pool: { inFlight: number; queued: number } }>(n, 'GET', '/state', undefined, 1000).catch(() => null)));
      if (states.every((st) => st && st.pool.inFlight === 0 && st.pool.queued === 0)) return;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /** Restore a clean idle state: no faults, no hung requests, every service up. */
  private async cleanup(): Promise<void> {
    this.manager.setMonitorInterval(1000);
    await this.manager.clearFaults();
    await this.manager.ensureAllUp();
    await this.manager.clearFaults();
  }
}

/**
 * A killed service restarts with empty in-memory counters, so the end-of-run read only sees post-restart traffic.
 * The orchestrator snapshots counters right before the kill; this adds the two together.
 */
export function mergeCounters(before: ServiceCounters, after: ServiceCounters): ServiceCounters {
  const out: Record<string, unknown> = { ...after };
  for (const [k, v] of Object.entries(before)) {
    const a = (after as unknown as Record<string, unknown>)[k];
    if (typeof v === 'number') {
      out[k] = k === 'maxInFlight' || k === 'maxQueueDepth' ? Math.max(v, Number(a ?? 0)) : v + Number(a ?? 0);
    } else if (k === 'downstream' && v && typeof v === 'object') {
      const merged: Record<string, Record<string, number>> = {};
      const aDown = (a ?? {}) as Record<string, Record<string, number>>;
      for (const [target, c] of Object.entries(v as Record<string, Record<string, number>>)) {
        merged[target] = Object.fromEntries(Object.entries(c).map(([ck, cv]) => [ck, cv + (aDown[target]?.[ck] ?? 0)]));
      }
      out[k] = merged;
    }
  }
  return out as unknown as ServiceCounters;
}

function describeFault(f: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof f.latencyMs === 'number' && f.latencyMs > 0) parts.push(`+${f.latencyMs} ms latency${f.latencyJitterMs ? ` (+/-${f.latencyJitterMs})` : ''}`);
  if (typeof f.errorRate === 'number' && f.errorRate > 0) parts.push(`${Math.round(f.errorRate * 100)}% HTTP ${f.errorStatus ?? 503}`);
  if (typeof f.timeoutRate === 'number' && f.timeoutRate > 0) parts.push(`${Math.round(f.timeoutRate * 100)}% hung requests`);
  return parts.join(', ') || 'none';
}

// re-export for tests
export { windowStats };
