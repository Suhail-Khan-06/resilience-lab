import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildResilienceConfig } from '../../src/resilience/config.js';
import type { ProcessServiceManager } from '../../src/control/serviceManager.js';
import { PROTECTED_BASE, UNPROTECTED_BASE } from '../../src/shared/scenarios.js';
import type { MechanismSettings } from '../../src/shared/types.js';
import { http, order, reset, startServices, state } from './helpers.js';

let m: ProcessServiceManager;
let gw: string;
beforeAll(async () => {
  m = await startServices();
  gw = m.url('gateway');
});
afterAll(async () => {
  await m.stop();
});

const withMech = (base: MechanismSettings, over: Partial<MechanismSettings>): MechanismSettings => ({ ...base, ...over });

describe('resilience mechanisms inside the live gateway and order service', () => {
  it('retry exhaustion: payment receives exactly 1 + maxRetries requests and no duplicate charge happens', async () => {
    const mech = withMech(UNPROTECTED_BASE, { timeoutMs: 500, retries: { enabled: true, maxRetries: 3, baseMs: 5, capMs: 20, jitter: 'full', budgetRatio: null, retryAtGatewayOrder: false } });
    await reset(m, buildResilienceConfig(mech, 1));
    await m.admin('payment', 'POST', '/fault', { errorRate: 1, errorStatus: 503 });
    const r = await order(gw, 'retry-exhaust');
    expect(r.status).toBe(502);
    const pay = (await state(m, 'payment')).counters;
    expect(pay.received).toBe(4); // 1 attempt + 3 retries
    expect(pay.chargesCommitted).toBe(0);
    const orderDown = (await state(m, 'order')).counters.downstream.payment;
    expect(orderDown).toMatchObject({ attempts: 4, retries: 3 });
  });

  it('retrying a flaky payment is safe: eventual success yields exactly one committed charge', async () => {
    const mech = withMech(UNPROTECTED_BASE, { timeoutMs: 500, retries: { enabled: true, maxRetries: 6, baseMs: 2, capMs: 10, jitter: 'full', budgetRatio: null, retryAtGatewayOrder: false } });
    await reset(m, buildResilienceConfig(mech, 5), 5);
    await m.admin('payment', 'POST', '/fault', { errorRate: 0.5, errorStatus: 503 });
    const results = [];
    for (let i = 0; i < 20; i++) results.push(await order(gw, `flaky-${i}`));
    const created = results.filter((r) => r.status === 201).length;
    const pay = (await state(m, 'payment')).counters;
    expect(created).toBeGreaterThan(15);
    expect(pay.chargesCommitted).toBe(created); // one charge per successful order, never more
    expect(pay.received).toBeGreaterThan(created); // retries really happened
  });

  it('timeout enforcement: a slow dependency is cut off at the configured deadline', async () => {
    const mech = withMech(UNPROTECTED_BASE, { timeoutMs: 150, orderRouteTimeoutMs: 2000 });
    await reset(m, buildResilienceConfig(mech, 1));
    await m.admin('catalog', 'POST', '/fault', { latencyMs: 1500 });
    const r = await http(`${gw}/api/catalog/items/1`);
    expect(r.status).toBe(504);
    expect(r.ms).toBeGreaterThan(140);
    expect(r.ms).toBeLessThan(600);
  });

  it('circuit breaker opens on live failures, sheds with x-rejected-by, and recovers via half-open probes', async () => {
    const mech = withMech(PROTECTED_BASE, {
      retries: { ...PROTECTED_BASE.retries, enabled: false },
      fallback: { enabled: false },
      breaker: { enabled: true, failureRateThreshold: 0.5, minimumCalls: 5, windowSize: 10, openMs: 800, halfOpenMaxCalls: 2 },
    });
    await reset(m, buildResilienceConfig(mech, 1));
    await m.admin('payment', 'POST', '/fault', { errorRate: 1, errorStatus: 503 });
    for (let i = 0; i < 8; i++) await order(gw, `cb-${i}`);
    expect((await state(m, 'order')).breakers.payment).toBe('open');
    const before = (await state(m, 'payment')).counters.received;
    const shed = await order(gw, 'cb-shed');
    expect(shed.status).toBe(503);
    expect(shed.headers.get('x-rejected-by')).toBe('circuit_breaker');
    expect((await state(m, 'payment')).counters.received).toBe(before); // payment was not contacted
    // dependency heals; after openMs the breaker probes and closes
    await m.admin('payment', 'DELETE', '/fault');
    await new Promise((r) => setTimeout(r, 900));
    expect((await order(gw, 'cb-probe-1')).status).toBe(201);
    expect((await order(gw, 'cb-probe-2')).status).toBe(201);
    expect((await state(m, 'order')).breakers.payment).toBe('closed');
    const ev = await m.admin<{ events: Array<{ from: string; to: string }> }>('order', 'GET', '/events?since=0');
    expect(ev.events.map((e) => `${e.from}>${e.to}`)).toEqual(['closed>open', 'open>half_open', 'half_open>closed']);
  });

  it('graceful degradation: payment outage yields a deferred (degraded) order instead of an error', async () => {
    await reset(m, buildResilienceConfig(PROTECTED_BASE, 1));
    await m.admin('payment', 'POST', '/fault', { errorRate: 1, errorStatus: 503 });
    const r = await order(gw, 'degrade-1');
    expect(r.status).toBe(202);
    expect(r.headers.get('x-degraded')).toBe('payment-deferred');
    expect(r.body.status).toBe('pending_payment');
    expect((await state(m, 'order')).counters.paymentDeferred).toBe(1);
  });

  it('graceful degradation: slow catalog is answered from the stale cache', async () => {
    await reset(m, buildResilienceConfig(withMech(PROTECTED_BASE, { timeoutMs: 120 }), 1));
    expect((await http(`${gw}/api/catalog/items/9`)).status).toBe(200); // warms the gateway cache
    await m.admin('catalog', 'POST', '/fault', { latencyMs: 1000 });
    const r = await http(`${gw}/api/catalog/items/9`);
    expect(r.status).toBe(200);
    expect(r.headers.get('x-degraded')).toBe('stale-cache');
    expect(r.body.stale).toBe(true);
    const uncached = await http(`${gw}/api/catalog/items/150`);
    expect(uncached.status).toBe(504); // nothing cached: honest failure, no invented data
  });

  it('gateway token bucket sheds excess load with 429 and the right marker', async () => {
    const mech = withMech(UNPROTECTED_BASE, { rateLimit: { enabled: true, ratePerSec: 5, burst: 10 } });
    await reset(m, buildResilienceConfig(mech, 1));
    const rs = await Promise.all(Array.from({ length: 40 }, (_, i) => http(`${gw}/api/catalog/items/${(i % 5) + 1}`)));
    const limited = rs.filter((r) => r.status === 429);
    expect(rs.filter((r) => r.status === 200).length).toBeLessThanOrEqual(12); // burst 10 (+ at most a refill token or two)
    expect(limited.length).toBeGreaterThanOrEqual(28);
    expect(limited.every((r) => r.headers.get('x-rejected-by') === 'rate_limiter')).toBe(true);
    expect((await state(m, 'gateway')).counters.rateLimited).toBe(limited.length);
  });

  it('bulkhead isolation: a slow payment cannot starve catalog reads when enabled, but does when disabled', async () => {
    const slow = { latencyMs: 2500 };
    const run = async (mech: MechanismSettings) => {
      await reset(m, buildResilienceConfig(mech, 1));
      await m.admin('payment', 'POST', '/fault', slow);
      // 80 slow orders arrive first (more than the 48 gateway workers), then catalog reads
      const orders = Array.from({ length: 80 }, (_, i) => http(`${gw}/api/orders`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `bh-${mech.bulkhead.enabled}-${i}` }, body: JSON.stringify({ itemId: 1, qty: 1 }) }).catch(() => null));
      await new Promise((r) => setTimeout(r, 150));
      const t0 = performance.now();
      const read = await http(`${gw}/api/catalog/items/3`).catch(() => ({ status: 0, ms: 99999 }));
      const readMs = performance.now() - t0;
      await m.admin('payment', 'DELETE', '/fault');
      await Promise.all(orders);
      return { status: read.status, readMs };
    };
    const protectedRun = await run(withMech(PROTECTED_BASE, { timeoutMs: 400, orderRouteTimeoutMs: 6000, retries: { ...PROTECTED_BASE.retries, enabled: false }, breaker: { ...PROTECTED_BASE.breaker, enabled: false }, fallback: { enabled: false } }));
    const unprotectedRun = await run(withMech(UNPROTECTED_BASE, { timeoutMs: 5000, orderRouteTimeoutMs: 6000 }));
    expect(protectedRun.status).toBe(200);
    expect(protectedRun.readMs).toBeLessThan(500); // isolated
    expect(unprotectedRun.readMs).toBeGreaterThan(1500); // queued behind slow orders (head-of-line blocking)
  });
});
