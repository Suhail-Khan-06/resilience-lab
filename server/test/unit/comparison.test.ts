import { describe, expect, it } from 'vitest';
import { buildComparison } from '../../src/control/comparison.js';
import { mergeCounters } from '../../src/control/orchestrator.js';
import { windowStats } from '../../src/control/metrics.js';
import type { Outcome, RunResult, ServiceCounters } from '../../src/shared/types.js';

/** Minimal synthetic run: only the fields comparison reads. */
function run(label: 'unprotected' | 'protected', i: number, o: { success: number; degraded?: number; failed?: number; recovery: number | null; p: number }): RunResult {
  const samples = [
    ...Array.from({ length: o.success }, () => ({ t: 0, latencyMs: o.p, outcome: 'success' as Outcome, phase: 'fault' as const, status: 200, kind: 'catalog' as const })),
    ...Array.from({ length: o.degraded ?? 0 }, () => ({ t: 0, latencyMs: 5, outcome: 'degraded' as Outcome, phase: 'fault' as const, status: 200, kind: 'order' as const })),
    ...Array.from({ length: o.failed ?? 0 }, () => ({ t: 0, latencyMs: 5, outcome: 'failed' as Outcome, phase: 'fault' as const, status: 500, kind: 'order' as const })),
  ];
  const fault = windowStats(samples, 10);
  const empty = windowStats([], 1);
  return {
    runId: `${label}-${i}`, label, repeatIndex: i, mechanisms: {} as never, startedAt: '', durationSec: 24, status: 'completed',
    overall: fault, phases: { baseline: empty, fault, recovery: empty }, timeline: [], events: [], recoveryTimeSec: o.recovery, recoveryNote: '',
    peakConcurrency: 1, clientDropped: 0, warmupRequests: 20, breakerTransitions: [], serviceCounters: {},
    faultByKind: { catalog: { total: 0, successRate: null, availability: null, p95Success: null }, order: { total: 0, successRate: null, availability: null, p95Success: null } },
    retryAttempts: 0, rateLimitedByGateway: 0, breakerRejections: 0, bulkheadRejections: 0, paymentAmplification: null, duplicateChargesPrevented: 0,
  };
}
const labels = { unprotected: 'U', protected: 'P' };
const metric = (c: ReturnType<typeof buildComparison>, key: string) => c!.metrics.find((m) => m.key === key)!;

describe('comparison verdicts', () => {
  it('counts trials that never recovered as the worst value instead of dropping them', () => {
    const runs = [
      ...[0, 1, 2].map((i) => run('unprotected', i, { success: 80, failed: 20, recovery: 1, p: 20 })),
      // protected: 2 of 3 trials never recovered, one recovered in 0.5 s
      run('protected', 0, { success: 80, failed: 20, recovery: null, p: 20 }),
      run('protected', 1, { success: 80, failed: 20, recovery: null, p: 20 }),
      run('protected', 2, { success: 80, failed: 20, recovery: 0.5, p: 20 }),
    ];
    const rec = metric(buildComparison({ runs, labels }), 'recovery');
    expect(rec.protected.neverRecovered).toBe(true);
    expect(rec.protected.median).toBeNull();
    expect(rec.verdict).toBe('worse');
  });

  it('a single non-recovering trial does not hide a recovery when the majority recovered', () => {
    const runs = [
      ...[0, 1, 2].map((i) => run('unprotected', i, { success: 80, failed: 20, recovery: 1, p: 20 })),
      run('protected', 0, { success: 80, failed: 20, recovery: 0.5, p: 20 }),
      run('protected', 1, { success: 80, failed: 20, recovery: 0.5, p: 20 }),
      run('protected', 2, { success: 80, failed: 20, recovery: null, p: 20 }),
    ];
    const rec = metric(buildComparison({ runs, labels }), 'recovery');
    expect(rec.protected.neverRecovered).toBe(false);
    expect(rec.protected.median).toBe(0.5);
    expect(rec.protected.max).toBeNull(); // the max is "never"
  });

  it('reports "inconclusive" when medians differ but trial ranges overlap', () => {
    const runs = [
      run('unprotected', 0, { success: 100, recovery: 0, p: 1642 }),
      run('unprotected', 1, { success: 100, recovery: 0, p: 20 }),
      run('unprotected', 2, { success: 100, recovery: 0, p: 1300 }),
      ...[0, 1, 2].map((i) => run('protected', i, { success: 100, recovery: 0, p: 20 })),
    ];
    const p95 = metric(buildComparison({ runs, labels }), 'fault.p95');
    expect(p95.unprotected.median).toBe(1300);
    expect(p95.verdict).toBe('inconclusive');
  });

  it('reports better/worse only when ranges are disjoint', () => {
    const runs = [
      ...[0, 1, 2].map((i) => run('unprotected', i, { success: 40, failed: 60, recovery: 0, p: 20 })),
      ...[0, 1, 2].map((i) => run('protected', i, { success: 90, failed: 10, recovery: 0, p: 20 })),
    ];
    expect(metric(buildComparison({ runs, labels }), 'fault.successRate').verdict).toBe('better');
  });

  it('separates strict success from degraded availability in the generated text', () => {
    const runs = [run('unprotected', 0, { success: 60, failed: 40, recovery: 0, p: 20 }), run('protected', 0, { success: 60, degraded: 40, recovery: 0, p: 20 })];
    const c = buildComparison({ runs, labels })!;
    expect(metric(c, 'fault.successRate').verdict).toBe('similar');
    expect(metric(c, 'fault.availability').verdict).toBe('better');
    expect(c.conclusions.join(' ')).toMatch(/degraded responses, not full successes/);
    expect(c.caveats.join(' ')).toMatch(/Single trial/);
  });

  it('returns null without both configurations', () => {
    expect(buildComparison({ runs: [run('protected', 0, { success: 1, recovery: 0, p: 1 })], labels })).toBeNull();
  });
});

describe('mergeCounters (restart loses in-memory counters)', () => {
  const base = { received: 0, s2xx: 0, s4xx: 0, s5xx: 0, faultErrors: 0, faultHangs: 0, faultLatencyInjected: 0, overloadRejections: 0, maxInFlight: 0, maxQueueDepth: 0 };
  it('sums counters, takes the max of high-water marks and merges per-downstream counters', () => {
    const before = { ...base, received: 100, chargesCommitted: 40, maxInFlight: 4, downstream: { payment: { calls: 10, retries: 3 } } } as unknown as ServiceCounters;
    const after = { ...base, received: 30, chargesCommitted: 5, maxInFlight: 2, downstream: { payment: { calls: 4, retries: 1 } } } as unknown as ServiceCounters;
    const m = mergeCounters(before, after);
    expect(m.received).toBe(130);
    expect(m.chargesCommitted).toBe(45);
    expect(m.maxInFlight).toBe(4);
    expect(m.downstream!.payment).toMatchObject({ calls: 14, retries: 4 });
  });
});
