import { describe, expect, it } from 'vitest';
import { resolveExperiment } from '../../src/control/validation.js';
import { csvCell, toCsv } from '../../src/control/report.js';
import { LOCAL_LIMITS, PUBLIC_LIMITS, SCENARIOS } from '../../src/shared/scenarios.js';
import type { ExperimentResult } from '../../src/shared/types.js';

const ok = (raw: unknown, p = LOCAL_LIMITS) => {
  const r = resolveExperiment(raw, p);
  if (!r.ok) throw new Error(r.errors.join('; '));
  return r.value;
};
const bad = (raw: unknown, p = LOCAL_LIMITS) => {
  const r = resolveExperiment(raw, p);
  if (r.ok) throw new Error('expected rejection');
  return r.errors.join(' | ');
};

describe('experiment validation', () => {
  it('accepts every built-in scenario with defaults under both profiles', () => {
    for (const s of SCENARIOS) {
      for (const p of [LOCAL_LIMITS, PUBLIC_LIMITS]) {
        for (const mode of ['unprotected', 'protected', 'compare'] as const) {
          const v = ok({ scenarioId: s.id, mode }, p);
          expect(v.plannedSec).toBeLessThanOrEqual(p.maxExperimentSec);
        }
      }
    }
  });

  it('rejects unknown scenarios, unknown fields and wrong types', () => {
    expect(bad({ scenarioId: 'nope', mode: 'compare' })).toContain('scenarioId');
    expect(bad({ scenarioId: 'payment-outage', mode: 'compare', url: 'http://evil.example' })).toMatch(/unrecognized/i);
    expect(bad({ scenarioId: 'payment-outage', mode: 'compare', params: { targetUrl: 'http://evil.example' } })).toMatch(/unrecognized/i);
    expect(bad({ scenarioId: 'payment-outage', mode: 'compare', params: { baseRps: '50' } })).toContain('baseRps');
    expect(bad('payment-outage')).toBeTruthy();
    expect(bad(null)).toBeTruthy();
  });

  it('enforces rate, concurrency, duration, timeout and retry limits', () => {
    expect(bad({ scenarioId: 'payment-outage', mode: 'protected', params: { baseRps: 10_000 } })).toContain('baseRps');
    expect(bad({ scenarioId: 'payment-outage', mode: 'protected', params: { maxInFlight: 100_000 } })).toContain('maxInFlight');
    expect(bad({ scenarioId: 'payment-outage', mode: 'protected', params: { faultSec: 600 } })).toContain('faultSec');
    expect(bad({ scenarioId: 'payment-outage', mode: 'protected', params: { clientTimeoutMs: 1_000_000 } })).toContain('clientTimeoutMs');
    expect(bad({ scenarioId: 'payment-outage', mode: 'protected', mechanisms: { retries: { maxRetries: 50 } } })).toContain('maxRetries');
    expect(bad({ scenarioId: 'payment-outage', mode: 'protected', repeats: 99 })).toContain('repeats');
    expect(bad({ scenarioId: 'payment-outage', mode: 'protected', params: { orderRatio: 2 } })).toContain('orderRatio');
  });

  it('enforces the total request budget and total experiment duration', () => {
    const e = bad({ scenarioId: 'traffic-surge', mode: 'protected', params: { baseRps: 600, faultRps: 600, baselineSec: 60, faultSec: 60, recoverySec: 60 } });
    expect(e).toMatch(/requests per run|duration/);
    const e2 = bad({ scenarioId: 'payment-outage', mode: 'compare', repeats: 5, params: { baselineSec: 60, faultSec: 60, recoverySec: 20 } });
    expect(e2).toMatch(/experiment duration|run duration/);
  });

  it('public profile is much tighter than local', () => {
    const body = { scenarioId: 'payment-outage', mode: 'compare', params: { baselineSec: 30 } };
    expect(bad(body, PUBLIC_LIMITS)).toContain('baselineSec');
    expect(() => ok(body, LOCAL_LIMITS)).not.toThrow();
    expect(bad({ scenarioId: 'payment-outage', mode: 'protected', repeats: 2 }, PUBLIC_LIMITS)).toContain('repeats');
    expect(bad({ scenarioId: 'payment-outage', mode: 'protected', params: { baseRps: 200 } }, PUBLIC_LIMITS)).toContain('baseRps');
  });

  it('rejects inconsistent mechanism and crash settings', () => {
    expect(bad({ scenarioId: 'payment-outage', mode: 'protected', mechanisms: { breaker: { windowSize: 5, minimumCalls: 9 } } })).toContain('minimumCalls');
    expect(bad({ scenarioId: 'crash-recovery', mode: 'protected', params: { faultSec: 3, crashDownMs: 9000 } })).toContain('crashDownMs');
  });

  it('merges user overrides onto the scenario defaults', () => {
    const v = ok({ scenarioId: 'payment-outage', mode: 'compare', params: { baseRps: 25, fault: { errorRate: 0.5 } }, mechanisms: { breaker: { openMs: 3000 }, rateLimit: { enabled: true } } });
    expect(v.params.baseRps).toBe(25);
    expect(v.params.fault).toMatchObject({ errorRate: 0.5 });
    expect(v.protected.breaker.openMs).toBe(3000);
    expect(v.protected.breaker.failureRateThreshold).toBe(0.5); // untouched default
    expect(v.protected.rateLimit.enabled).toBe(true);
    expect(v.unprotected.breaker.enabled).toBe(false);
    expect(v.runCount).toBe(2);
  });

  it('scales public defaults by the load scale', () => {
    const local = ok({ scenarioId: 'traffic-surge', mode: 'protected' }, LOCAL_LIMITS);
    const pub = ok({ scenarioId: 'traffic-surge', mode: 'protected' }, PUBLIC_LIMITS);
    expect(pub.params.faultRps).toBeLessThan(local.params.faultRps);
    expect(pub.params.faultRps).toBeLessThanOrEqual(PUBLIC_LIMITS.maxRps);
    expect(pub.params.maxInFlight).toBeLessThanOrEqual(PUBLIC_LIMITS.maxInFlight);
  });
});

describe('CSV report', () => {
  it('neutralises spreadsheet formula injection and escapes commas, quotes and newlines', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"');
    expect(csvCell(null)).toBe('');
    expect(csvCell(-5)).toBe('-5'); // numbers are never prefixed
    expect(csvCell(1.23456789)).toBe('1.2346');
  });

  it('writes a header row and both sections', () => {
    const exp = { id: 'e1', scenarioId: 'payment-outage', mode: 'protected', status: 'completed', createdAt: 'x', params: { seed: 1 }, environment: { node: 'v', cpuCount: 1, cpuModel: 'cpu, x' }, runs: [] } as unknown as ExperimentResult;
    const csv = toCsv(exp);
    expect(csv).toContain('experiment,scenario,config,repeat,phase');
    expect(csv).toContain('experiment,config,repeat,t_s,phase');
  });
});
