import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startControlPlane, type RunningServer } from '../../src/server.js';
import type { ExperimentResult } from '../../src/shared/types.js';

let s: RunningServer;
let base: string;

beforeAll(async () => {
  s = await startControlPlane({ PORT: '0', HOST: '127.0.0.1', LAB_PROFILE: 'local', LAB_INTERNAL_TOKEN: 'exp-test-token', STATIC_DIR: '' });
  base = `http://127.0.0.1:${s.port}`;
});
afterAll(async () => {
  await s.shutdown();
});

const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const get = async <T = any>(path: string) => (await fetch(base + path)).json() as Promise<T>;
async function waitDone(id: string, timeoutMs = 90_000): Promise<ExperimentResult> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const e = await get<ExperimentResult>(`/api/experiments/${id}`);
    if (e.status !== 'running') return e;
    if (Date.now() > end) throw new Error('experiment did not finish');
    await new Promise((r) => setTimeout(r, 300));
  }
}
async function assertIdleAndClean() {
  await s.manager.pollAll();
  for (const h of s.manager.health()) {
    expect(h.status, `${h.name} should be up`).toBe('up');
    expect(h.fault?.errorRate, `${h.name} fault errorRate`).toBe(0);
    expect(h.fault?.latencyMs, `${h.name} fault latency`).toBe(0);
    expect(h.fault?.timeoutRate, `${h.name} fault hang`).toBe(0);
  }
}

const quick = { baselineSec: 2, faultSec: 3, recoverySec: 3, baseRps: 30, faultRps: 30 };

describe('paired protected vs unprotected experiment', () => {
  it('runs both configurations against live services and reports honest metrics', async () => {
    const r = await post('/api/experiments', { scenarioId: 'payment-outage', mode: 'compare', params: quick });
    expect(r.status).toBe(202);
    const { id } = (await r.json()) as { id: string };
    const e = await waitDone(id);
    expect(e.status).toBe('completed');
    expect(e.runs.map((x) => x.label)).toEqual(['unprotected', 'protected']);
    const [u, p] = e.runs as [typeof e.runs[0], typeof e.runs[0]];

    // metric bookkeeping is exact
    for (const run of e.runs) {
      const sum = Object.values(run.overall.counts).reduce((a, b) => a + b, 0);
      expect(sum).toBe(run.overall.total);
      expect(run.phases.baseline.total + run.phases.fault.total + run.phases.recovery.total).toBe(run.overall.total);
      expect(run.timeline.reduce((n, t) => n + t.total, 0)).toBe(run.overall.total);
      expect(run.overall.total).toBeGreaterThan(200);
      expect(run.phases.baseline.successRate).toBeGreaterThan(0.98);
      // the gateway saw exactly the requests the client issued (warm-up counters were reset)
      expect(run.serviceCounters.gateway!.received).toBe(run.overall.total);
    }
    // real fault: unprotected orders fail, protected orders degrade
    expect(u.phases.fault.counts.failed).toBeGreaterThan(10);
    expect(u.phases.fault.counts.degraded).toBe(0);
    expect(p.phases.fault.counts.degraded).toBeGreaterThan(10);
    expect(p.phases.fault.counts.failed).toBeLessThan(u.phases.fault.counts.failed);
    // a degraded response is never a success
    expect(p.phases.fault.successRate).toBeLessThan(p.phases.fault.availability!);
    // the breaker is the reason payment saw fewer requests
    expect(p.breakerTransitions.some((t) => t.to === 'open')).toBe(true);
    expect(p.serviceCounters.payment!.received).toBeLessThan(u.serviceCounters.payment!.received);
    expect(p.paymentAmplification!).toBeLessThan(u.paymentAmplification!);
    // comparison + methodology fields exist
    expect(e.comparison!.metrics.length).toBeGreaterThan(10);
    expect(e.comparison!.conclusions.length).toBeGreaterThan(2);
    expect(e.environment.cpuCount).toBeGreaterThan(0);
    expect(e.limitations.length).toBeGreaterThan(3);
    await assertIdleAndClean();

    // reports
    const json = await fetch(`${base}/api/experiments/${id}/report.json`);
    expect(json.headers.get('content-disposition')).toContain('attachment');
    expect(((await json.json()) as ExperimentResult).id).toBe(id);
    const csv = await (await fetch(`${base}/api/experiments/${id}/report.csv`)).text();
    expect(csv).toContain('experiment,scenario,config,repeat,phase');
    expect(csv.split('\n').filter((l) => l.startsWith(`${id},unprotected,0,`)).length).toBeGreaterThan(5); // timeline rows
    const list = await get<any[]>('/api/experiments');
    expect(list[0].id).toBe(id);
  });

  it('with no fault every request succeeds and nothing is rejected or degraded', async () => {
    const r = await post('/api/experiments', { scenarioId: 'payment-outage', mode: 'protected', params: { ...quick, fault: { errorRate: 0 } } });
    const { id } = (await r.json()) as { id: string };
    const e = await waitDone(id);
    const run = e.runs[0]!;
    expect(run.overall.counts.success).toBe(run.overall.total);
    expect(run.overall.counts.degraded + run.overall.counts.rejected + run.overall.counts.failed + run.overall.counts.timeout).toBe(0);
    expect(run.breakerTransitions).toHaveLength(0);
    // every order that succeeded was charged exactly once
    expect(run.serviceCounters.payment!.chargesCommitted).toBe(run.serviceCounters.order!.ordersCreated);
  });

  it('crash scenario: a real process kill produces connection errors, a restart event and a recovery time', async () => {
    const r = await post('/api/experiments', { scenarioId: 'crash-recovery', mode: 'unprotected', params: { baselineSec: 2, faultSec: 4, recoverySec: 5, baseRps: 25, faultRps: 25, crashDownMs: 1500 } });
    const { id } = (await r.json()) as { id: string };
    const e = await waitDone(id);
    expect(e.status).toBe('completed');
    const run = e.runs[0]!;
    const kinds = run.events.map((x) => x.kind);
    expect(kinds).toContain('service_crashed');
    expect(kinds).toContain('service_restarted');
    expect(run.phases.fault.counts.failed).toBeGreaterThan(5);
    expect(run.faultByKind.catalog.successRate).toBeGreaterThan(0.95); // catalog is independent of payment
    expect(run.faultByKind.order.successRate).toBeLessThan(0.9);
    expect(run.recoveryTimeSec).not.toBeNull();
    // payment's counters died with the process: the pre-crash snapshot must be included
    expect(run.serviceCounters.payment!.received).toBeGreaterThan(0);
    expect(run.paymentAmplification!).toBeGreaterThan(0);
    const baselineOrders = run.timeline.filter((t) => t.phase === 'baseline').reduce((n, t) => n + t.total, 0) * 0.4; // ~40% orders
    expect(run.serviceCounters.payment!.received).toBeGreaterThan(baselineOrders * 0.6); // baseline traffic is counted, not only post-restart traffic
    await assertIdleAndClean();
  });
});

describe('cancellation and cleanup', () => {
  it('cancelling mid-fault stops the load, keeps partial results and restores every service', async () => {
    const r = await post('/api/experiments', { scenarioId: 'crash-recovery', mode: 'protected', params: { baselineSec: 2, faultSec: 8, recoverySec: 4, baseRps: 20, faultRps: 20, crashDownMs: 6000 } });
    const { id } = (await r.json()) as { id: string };
    await new Promise((res) => setTimeout(res, 4200)); // payment is now killed
    const c = await post(`/api/experiments/${id}/cancel`, {});
    expect(c.status).toBe(202);
    const e = await waitDone(id, 30_000);
    expect(e.status).toBe('cancelled');
    expect(e.runs[0]!.status).toBe('cancelled');
    expect(e.runs[0]!.overall.total).toBeGreaterThan(20);
    expect(e.runs[0]!.overall.total).toBeLessThan(20 * 14); // far fewer than a full run
    await assertIdleAndClean(); // payment restarted, faults cleared
    expect((await get<any>('/api/state')).active).toBeNull();
    // a new experiment can start immediately afterwards
    const r2 = await post('/api/experiments', { scenarioId: 'payment-outage', mode: 'unprotected', params: { baselineSec: 2, faultSec: 2, recoverySec: 2, baseRps: 10, faultRps: 10 } });
    expect(r2.status).toBe(202);
    await waitDone(((await r2.json()) as { id: string }).id);
  });

  it('refuses a second concurrent experiment and cancelling a finished one', async () => {
    const r = await post('/api/experiments', { scenarioId: 'payment-outage', mode: 'unprotected', params: { baselineSec: 2, faultSec: 2, recoverySec: 2, baseRps: 10, faultRps: 10 } });
    const { id } = (await r.json()) as { id: string };
    const second = await post('/api/experiments', { scenarioId: 'payment-outage', mode: 'unprotected', params: { baselineSec: 2, faultSec: 2, recoverySec: 2 } });
    expect(second.status).toBe(409);
    expect((await post('/api/services/payment/restart', {})).status).toBe(409);
    await waitDone(id);
    expect((await post(`/api/experiments/${id}/cancel`, {})).status).toBe(409);
  });

  it('reset restores a clean state', async () => {
    await s.manager.admin('catalog', 'POST', '/fault', { latencyMs: 500, errorRate: 0.5 });
    const r = await post('/api/reset', {});
    expect(r.status).toBe(200);
    await assertIdleAndClean();
  });
});

describe('API input validation and streaming', () => {
  it('rejects invalid requests with 400 and a useful message', async () => {
    for (const body of [
      '{not json',
      { scenarioId: 'x', mode: 'compare' },
      { scenarioId: 'payment-outage', mode: 'compare', params: { baseRps: 999999 } },
      { scenarioId: 'payment-outage', mode: 'compare', params: { gatewayUrl: 'http://169.254.169.254/' } },
      { scenarioId: 'payment-outage', mode: 'compare', mechanisms: { retries: { maxRetries: 1000 } } },
      [],
    ]) {
      const r = await post('/api/experiments', body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      const j = (await r.json()) as { error: string };
      expect(j.error.length).toBeGreaterThan(3);
    }
    expect((await fetch(`${base}/api/experiments/does-not-exist`)).status).toBe(404);
    expect((await fetch(`${base}/api/nope`)).status).toBe(404);
    expect((await post('/api/services/evil/restart', {})).status).toBe(404);
    await assertIdleAndClean();
  });

  it('rejects cross-origin state-changing requests (CSRF) but allows same-origin and header-less clients', async () => {
    const evil = await fetch(`${base}/api/reset`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
    expect(evil.status).toBe(403);
    const evilStart = await fetch(`${base}/api/experiments`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: JSON.stringify({ scenarioId: 'payment-outage', mode: 'compare' }) });
    expect(evilStart.status).toBe(403);
    const same = await fetch(`${base}/api/experiments/nope/cancel`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: '{}' });
    expect(same.status).toBe(409); // passed the origin check, then "not running"
    expect((await fetch(`${base}/api/state`, { headers: { origin: 'https://evil.example' } })).status).toBe(200); // reads are fine
  });

  it('the registration endpoint requires the internal token and a well-formed body', async () => {
    expect((await post('/internal/register', { name: 'catalog', url: 'http://127.0.0.1:1', pid: 1, startedAt: 1 })).status).toBe(401);
    const bad = await fetch(`${base}/internal/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-lab-token': 'exp-test-token' }, body: JSON.stringify({ name: 'catalog', url: 'http://evil.example/x', pid: 1 }) });
    expect(bad.status).toBe(400);
  });

  it('streams ticks, timeline events and completion over SSE', async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/stream`, { signal: ctrl.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const seen = new Set<string>();
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const reading = (async () => {
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (const m of buf.matchAll(/event: (\w+)/g)) seen.add(m[1]!);
        if (seen.has('experiment_done')) break;
      }
    })().catch(() => undefined);
    const r = await post('/api/experiments', { scenarioId: 'payment-outage', mode: 'protected', params: { baselineSec: 2, faultSec: 2, recoverySec: 2, baseRps: 10, faultRps: 10 } });
    await waitDone(((await r.json()) as { id: string }).id);
    await Promise.race([reading, new Promise((x) => setTimeout(x, 3000))]);
    ctrl.abort();
    for (const t of ['hello', 'health', 'progress', 'tick', 'event', 'experiment_done']) expect(seen.has(t), `missing SSE event ${t}`).toBe(true);
  });
});
