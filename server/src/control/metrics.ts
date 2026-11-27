import {
  OUTCOMES,
  type KindStats,
  type LatencyStats,
  type Outcome,
  type OutcomeCounts,
  type Phase,
  type TimelinePoint,
  type WindowStats,
} from '../shared/types.js';

export interface Sample {
  /** Issue time, ms since measurement start. */
  t: number;
  latencyMs: number;
  outcome: Outcome;
  phase: Phase;
  status: number;
  kind: 'order' | 'catalog';
}

export const BUCKET_MS = 500;

/** Nearest-rank percentile on an ascending-sorted array. p in (0,100]. O(1) after sorting. */
export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] ?? null;
}

export function latencyStats(values: number[]): LatencyStats {
  if (values.length === 0) return { count: 0, mean: null, p50: null, p95: null, p99: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  let sum = 0;
  for (const v of sorted) sum += v;
  return {
    count: sorted.length,
    mean: sum / sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1] ?? null,
  };
}

export function emptyCounts(): OutcomeCounts {
  return { success: 0, degraded: 0, failed: 0, timeout: 0, rate_limited: 0, rejected: 0 };
}

const ratio = (n: number, d: number): number | null => (d > 0 ? n / d : null);

export function windowStats(samples: Sample[], durationSec: number): WindowStats {
  const counts = emptyCounts();
  const lat = { success: [] as number[], degraded: [] as number[], failure: [] as number[], rejected: [] as number[] };
  for (const s of samples) {
    counts[s.outcome]++;
    if (s.outcome === 'success') lat.success.push(s.latencyMs);
    else if (s.outcome === 'degraded') lat.degraded.push(s.latencyMs);
    else if (s.outcome === 'failed' || s.outcome === 'timeout') lat.failure.push(s.latencyMs);
    else lat.rejected.push(s.latencyMs);
  }
  const total = samples.length;
  const dur = Math.max(durationSec, 1e-9);
  return {
    durationSec,
    total,
    counts,
    rps: total / dur,
    goodputRps: counts.success / dur,
    successRate: ratio(counts.success, total),
    availability: ratio(counts.success + counts.degraded, total),
    errorRate: ratio(counts.failed + counts.timeout, total),
    timeoutRate: ratio(counts.timeout, total),
    rejectionRate: ratio(counts.rate_limited + counts.rejected, total),
    latency: {
      success: latencyStats(lat.success),
      degraded: latencyStats(lat.degraded),
      failure: latencyStats(lat.failure),
      rejected: latencyStats(lat.rejected),
    },
  };
}

export interface PhasePlan {
  baselineMs: number;
  faultMs: number;
  recoveryMs: number;
}

export function phaseAt(tMs: number, plan: PhasePlan): Phase {
  if (tMs < plan.baselineMs) return 'baseline';
  if (tMs < plan.baselineMs + plan.faultMs) return 'fault';
  return 'recovery';
}

/**
 * Collects client-observed request outcomes for one run.
 * Samples are bounded by the request cap enforced before the run starts.
 * Also keeps a "live interval" accumulator drained once per tick for streaming.
 */
export class MetricsCollector {
  readonly samples: Sample[] = [];
  private inFlight = 0;
  peakInFlight = 0;
  clientDropped = 0;
  private bucketInFlightMax = new Map<number, number>();
  private interval = { counts: emptyCounts(), success: [] as number[], inFlightMax: 0 };

  constructor(
    private readonly plan: PhasePlan,
    readonly bucketMs = BUCKET_MS,
  ) {}

  get active(): number {
    return this.inFlight;
  }

  /** Called when a request is issued (t = ms since start). */
  begin(tMs: number): void {
    this.inFlight++;
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight);
    this.interval.inFlightMax = Math.max(this.interval.inFlightMax, this.inFlight);
    const b = Math.floor(tMs / this.bucketMs);
    this.bucketInFlightMax.set(b, Math.max(this.bucketInFlightMax.get(b) ?? 0, this.inFlight));
  }

  /** Called when a request completes. */
  end(sample: Omit<Sample, 'phase'>): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    const s: Sample = { ...sample, phase: phaseAt(sample.t, this.plan) };
    this.samples.push(s);
    this.interval.counts[s.outcome]++;
    if (s.outcome === 'success') this.interval.success.push(s.latencyMs);
  }

  drop(): void {
    this.clientDropped++;
  }

  /** Snapshot and reset the live interval accumulator (used by the 500 ms tick). */
  drainInterval(tSec: number, intervalSec: number, phase: Phase): TimelinePoint {
    const c = this.interval.counts;
    const sorted = [...this.interval.success].sort((a, b) => a - b);
    const total = OUTCOMES.reduce((n, k) => n + c[k], 0);
    const point: TimelinePoint = {
      t: tSec,
      phase,
      total,
      success: c.success,
      degraded: c.degraded,
      failed: c.failed,
      timeout: c.timeout,
      rate_limited: c.rate_limited,
      rejected: c.rejected,
      rps: total / Math.max(intervalSec, 1e-9),
      p50Success: percentile(sorted, 50),
      p95Success: percentile(sorted, 95),
      inFlightMax: Math.max(this.interval.inFlightMax, this.inFlight),
    };
    this.interval = { counts: emptyCounts(), success: [], inFlightMax: this.inFlight };
    return point;
  }

  phaseStats(phase: Phase): WindowStats {
    const durMs = phase === 'baseline' ? this.plan.baselineMs : phase === 'fault' ? this.plan.faultMs : this.plan.recoveryMs;
    return windowStats(
      this.samples.filter((s) => s.phase === phase),
      durMs / 1000,
    );
  }

  faultByKind(): Record<'catalog' | 'order', KindStats> {
    const out = {} as Record<'catalog' | 'order', KindStats>;
    for (const kind of ['catalog', 'order'] as const) {
      const w = windowStats(
        this.samples.filter((s) => s.phase === 'fault' && s.kind === kind),
        this.plan.faultMs / 1000,
      );
      out[kind] = { total: w.total, successRate: w.successRate, availability: w.availability, p95Success: w.latency.success.p95 };
    }
    return out;
  }

  overallStats(): WindowStats {
    const total = (this.plan.baselineMs + this.plan.faultMs + this.plan.recoveryMs) / 1000;
    return windowStats(this.samples, total);
  }

  /** Per-bucket timeline keyed by ISSUE time (so each point describes requests sent in that window). */
  timeline(): TimelinePoint[] {
    const totalMs = this.plan.baselineMs + this.plan.faultMs + this.plan.recoveryMs;
    const n = Math.ceil(totalMs / this.bucketMs);
    const buckets: Sample[][] = Array.from({ length: n }, () => []);
    for (const s of this.samples) {
      const i = Math.min(n - 1, Math.max(0, Math.floor(s.t / this.bucketMs)));
      buckets[i]!.push(s);
    }
    return buckets.map((list, i) => {
      const counts = emptyCounts();
      const succ: number[] = [];
      for (const s of list) {
        counts[s.outcome]++;
        if (s.outcome === 'success') succ.push(s.latencyMs);
      }
      succ.sort((a, b) => a - b);
      return {
        t: (i * this.bucketMs) / 1000,
        phase: phaseAt(i * this.bucketMs, this.plan),
        total: list.length,
        success: counts.success,
        degraded: counts.degraded,
        failed: counts.failed,
        timeout: counts.timeout,
        rate_limited: counts.rate_limited,
        rejected: counts.rejected,
        rps: list.length / (this.bucketMs / 1000),
        p50Success: percentile(succ, 50),
        p95Success: percentile(succ, 95),
        inFlightMax: this.bucketInFlightMax.get(i) ?? 0,
      };
    });
  }

  recovery(): { seconds: number | null; note: string } {
    return computeRecoveryTime(this.timeline(), this.plan, this.phaseStats('baseline').successRate);
  }
}

/**
 * Recovery time: seconds from the end of the fault until the success rate is back at >= 90% of the
 * baseline success rate. "Back" means: two consecutive sliding 1-second windows (2 buckets each) both
 * contain at least one request and both reach the threshold.
 * Returns 0 if the first qualifying window starts at the end of the fault (e.g. the system never dropped below
 * the threshold), null if it never recovered.
 */
export function computeRecoveryTime(
  timeline: TimelinePoint[],
  plan: PhasePlan,
  baselineSuccessRate: number | null,
  bucketMs = BUCKET_MS,
): { seconds: number | null; note: string } {
  if (baselineSuccessRate === null) return { seconds: null, note: 'no baseline requests were recorded' };
  const threshold = 0.9 * baselineSuccessRate;
  const startBucket = Math.ceil((plan.baselineMs + plan.faultMs) / bucketMs);
  const winOk = (i: number): boolean => {
    const a = timeline[i];
    const b = timeline[i + 1];
    if (!a || !b) return false;
    const total = a.total + b.total;
    if (total < 1) return false;
    return (a.success + b.success) / total >= threshold;
  };
  for (let i = startBucket; i + 2 < timeline.length; i++) {
    if (winOk(i) && winOk(i + 1)) {
      const seconds = Math.max(0, (i * bucketMs - (plan.baselineMs + plan.faultMs)) / 1000);
      return { seconds, note: `success rate >= ${(threshold * 100).toFixed(0)}% (90% of baseline ${(baselineSuccessRate * 100).toFixed(0)}%) held for 2 consecutive 1 s windows` };
    }
  }
  return { seconds: null, note: `success rate did not return to >= ${(threshold * 100).toFixed(0)}% within the ${(plan.recoveryMs / 1000).toFixed(0)} s recovery phase` };
}
