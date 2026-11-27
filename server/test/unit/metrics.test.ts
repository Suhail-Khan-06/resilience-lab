import { describe, expect, it } from 'vitest';
import { classify } from '../../src/control/loadGenerator.js';
import { computeRecoveryTime, latencyStats, MetricsCollector, percentile, phaseAt, windowStats, type Sample } from '../../src/control/metrics.js';
import type { Outcome, TimelinePoint } from '../../src/shared/types.js';

const sample = (outcome: Outcome, latencyMs: number, t = 0, kind: 'order' | 'catalog' = 'catalog'): Sample => ({ t, latencyMs, outcome, phase: 'fault', status: 200, kind });

describe('percentile (nearest rank)', () => {
  const v = Array.from({ length: 100 }, (_, i) => i + 1);
  it('matches the textbook definition', () => {
    expect(percentile(v, 50)).toBe(50);
    expect(percentile(v, 95)).toBe(95);
    expect(percentile(v, 99)).toBe(99);
    expect(percentile(v, 100)).toBe(100);
  });
  it('handles tiny and empty samples', () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([7], 99)).toBe(7);
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
  });
  it('latencyStats sorts unsorted input and reports mean/max', () => {
    const s = latencyStats([30, 10, 20]);
    expect(s).toMatchObject({ count: 3, mean: 20, p50: 20, max: 30 });
    expect(latencyStats([])).toMatchObject({ count: 0, p50: null });
  });
});

describe('windowStats', () => {
  it('keeps success, degraded, failure and rejection latencies separate', () => {
    const s = windowStats(
      [sample('success', 100), sample('success', 120), sample('rejected', 1), sample('rate_limited', 1), sample('failed', 5), sample('timeout', 2000), sample('degraded', 30)],
      1,
    );
    expect(s.latency.success).toMatchObject({ count: 2, p50: 100 });
    expect(s.latency.rejected).toMatchObject({ count: 2, max: 1 });
    expect(s.latency.failure).toMatchObject({ count: 2, max: 2000 });
    expect(s.latency.degraded.count).toBe(1);
  });

  it('a rapidly rejected request never counts as success or improves success latency', () => {
    const slow = windowStats([sample('success', 400), sample('success', 420)], 1);
    const withRejections = windowStats([sample('success', 400), sample('success', 420), ...Array.from({ length: 100 }, () => sample('rejected', 1))], 1);
    expect(withRejections.latency.success.p50).toBe(slow.latency.success.p50);
    expect(withRejections.latency.success.p95).toBe(slow.latency.success.p95);
    expect(withRejections.counts.success).toBe(2);
    expect(withRejections.successRate).toBeCloseTo(2 / 102, 6);
    expect(withRejections.goodputRps).toBe(2);
  });

  it('computes the documented rates', () => {
    const s = windowStats([sample('success', 1), sample('success', 1), sample('degraded', 1), sample('failed', 1), sample('timeout', 1), sample('rate_limited', 1), sample('rejected', 1), sample('failed', 1)], 2);
    expect(s.total).toBe(8);
    expect(s.rps).toBe(4);
    expect(s.goodputRps).toBe(1);
    expect(s.successRate).toBe(2 / 8);
    expect(s.availability).toBe(3 / 8);
    expect(s.errorRate).toBe(3 / 8); // failed x2 + timeout
    expect(s.timeoutRate).toBe(1 / 8);
    expect(s.rejectionRate).toBe(2 / 8);
  });

  it('returns null rates for an empty window instead of NaN', () => {
    const s = windowStats([], 5);
    expect(s.successRate).toBeNull();
    expect(s.rps).toBe(0);
  });
});

describe('classify', () => {
  const h = (o: Record<string, string> = {}) => ({ get: (k: string) => o[k.toLowerCase()] ?? null });
  it('maps responses to outcomes', () => {
    expect(classify(200, h())).toBe('success');
    expect(classify(201, h())).toBe('success');
    expect(classify(200, h({ 'x-degraded': 'stale-cache' }))).toBe('degraded');
    expect(classify(202, h({ 'x-degraded': 'payment-deferred' }))).toBe('degraded');
    expect(classify(429, h({ 'x-rejected-by': 'rate_limiter' }))).toBe('rate_limited');
    expect(classify(503, h({ 'x-rejected-by': 'circuit_breaker' }))).toBe('rejected');
    expect(classify(503, h({ 'x-rejected-by': 'bulkhead' }))).toBe('rejected');
    expect(classify(504, h())).toBe('timeout');
    expect(classify(503, h())).toBe('failed'); // plain overload/fault is a failure, not a deliberate rejection
    expect(classify(502, h())).toBe('failed');
    expect(classify(400, h())).toBe('failed');
  });
});

describe('MetricsCollector', () => {
  const plan = { baselineMs: 2000, faultMs: 2000, recoveryMs: 2000 };
  it('assigns phases from issue time and tracks peak concurrency', () => {
    expect(phaseAt(0, plan)).toBe('baseline');
    expect(phaseAt(1999, plan)).toBe('baseline');
    expect(phaseAt(2000, plan)).toBe('fault');
    expect(phaseAt(4000, plan)).toBe('recovery');
    const c = new MetricsCollector(plan);
    c.begin(0);
    c.begin(1);
    c.begin(2);
    c.end({ t: 0, latencyMs: 5, outcome: 'success', status: 200, kind: 'catalog' });
    c.begin(3);
    expect(c.peakInFlight).toBe(3);
    expect(c.active).toBe(3);
    c.end({ t: 2500, latencyMs: 5, outcome: 'failed', status: 500, kind: 'order' });
    expect(c.phaseStats('baseline').total).toBe(1);
    expect(c.phaseStats('fault').counts.failed).toBe(1);
    expect(c.faultByKind().order.total).toBe(1);
  });

  it('timeline buckets partition every sample exactly once', () => {
    const c = new MetricsCollector(plan);
    for (let t = 0; t < 6000; t += 37) {
      c.begin(t);
      c.end({ t, latencyMs: 1, outcome: 'success', status: 200, kind: 'catalog' });
    }
    const total = c.timeline().reduce((n, p) => n + p.total, 0);
    expect(total).toBe(c.samples.length);
    expect(c.timeline()).toHaveLength(12);
  });
});

describe('recovery time', () => {
  const plan = { baselineMs: 1000, faultMs: 1000, recoveryMs: 4000 };
  const point = (i: number, success: number, total: number): TimelinePoint => ({ t: i * 0.5, phase: 'recovery', total, success, degraded: 0, failed: total - success, timeout: 0, rate_limited: 0, rejected: 0, rps: total * 2, p50Success: null, p95Success: null, inFlightMax: 0 });
  // 12 buckets of 500 ms; recovery phase starts at bucket 4
  const build = (rates: Array<[number, number]>) => rates.map(([s, t], i) => point(i, s, t));

  it('measures time from fault end to a sustained return to 90% of baseline', () => {
    const tl = build([[10, 10], [10, 10], [2, 10], [2, 10], [3, 10], [4, 10], [10, 10], [10, 10], [10, 10], [10, 10], [10, 10], [10, 10]]);
    const r = computeRecoveryTime(tl, plan, 1);
    expect(r.seconds).toBe(1); // bucket 6 starts 1 s after the fault ended (bucket 4)
  });

  it('is 0 when the system never degraded', () => {
    const tl = build(Array.from({ length: 12 }, () => [10, 10] as [number, number]));
    expect(computeRecoveryTime(tl, plan, 1).seconds).toBe(0);
  });

  it('is null when it never recovers', () => {
    const tl = build(Array.from({ length: 12 }, (_, i) => (i < 2 ? [10, 10] : [3, 10]) as [number, number]));
    const r = computeRecoveryTime(tl, plan, 1);
    expect(r.seconds).toBeNull();
    expect(r.note).toContain('did not return');
  });

  it('a single good bucket is not enough (needs two consecutive windows)', () => {
    const tl = build([[10, 10], [10, 10], [1, 10], [1, 10], [1, 10], [10, 10], [1, 10], [1, 10], [1, 10], [1, 10], [1, 10], [1, 10]]);
    expect(computeRecoveryTime(tl, plan, 1).seconds).toBeNull();
  });

  it('reports null when there is no baseline', () => {
    expect(computeRecoveryTime([], plan, null).seconds).toBeNull();
  });
});
