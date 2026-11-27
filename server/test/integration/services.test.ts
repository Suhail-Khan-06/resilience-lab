import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProcessServiceManager } from '../../src/control/serviceManager.js';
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

describe('independent HTTP services', () => {
  it('runs four separate OS processes on distinct ports', async () => {
    const h = m.health();
    expect(h.every((s) => s.status === 'up')).toBe(true);
    const pids = new Set((await Promise.all(h.map((s) => state(m, s.name)))).map((s) => s.pid));
    expect(pids.size).toBe(4);
    expect(pids.has(process.pid)).toBe(false);
    expect(new Set(h.map((s) => s.url)).size).toBe(4);
  });

  it('serves a catalog read through gateway -> catalog over real HTTP', async () => {
    await reset(m);
    const r = await http(`${gw}/api/catalog/items/7`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: 7, sku: 'SKU-1006' });
    expect((await state(m, 'catalog')).counters.received).toBe(1);
  });

  it('creates an order through gateway -> order -> catalog + payment', async () => {
    await reset(m);
    const r = await order(gw, 'it-order-1', 3);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ itemId: 3, qty: 2, status: 'paid' });
    expect((await state(m, 'payment')).counters.chargesCommitted).toBe(1);
    expect((await state(m, 'catalog')).counters.received).toBe(1);
  });

  it('replays an order with the same idempotency key without charging twice', async () => {
    await reset(m);
    const a = await order(gw, 'dup-key');
    const b = await order(gw, 'dup-key');
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.headers.get('x-idempotent-replay')).toBe('true');
    expect(b.body.orderId).toBe(a.body.orderId);
    const pay = (await state(m, 'payment')).counters;
    expect(pay.chargesCommitted).toBe(1);
    expect(pay.received).toBe(1); // the replay was answered by the order service's store
  });

  it('concurrent duplicate orders with one idempotency key create exactly one order and one charge', async () => {
    await reset(m);
    await m.admin('payment', 'POST', '/fault', { latencyMs: 150 }); // widen the race window
    const rs = await Promise.all(Array.from({ length: 6 }, () => order(gw, 'race-key')));
    expect(rs.every((r) => r.status === 201)).toBe(true);
    expect(new Set(rs.map((r) => r.body.orderId)).size).toBe(1);
    expect(rs.filter((r) => r.headers.get('x-idempotent-replay') === 'true')).toHaveLength(5);
    const o = (await state(m, 'order')).counters;
    expect(o.ordersCreated).toBe(1);
    expect((await state(m, 'payment')).counters.received).toBe(1);
    await m.admin('payment', 'DELETE', '/fault');
  });

  it('payment never double-charges when the same idempotency key arrives twice', async () => {
    await reset(m);
    const send = () => http(`${m.url('payment')}/charge`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'pay-1' }, body: JSON.stringify({ orderId: 'o', amountCents: 500 }) });
    const rs = await Promise.all([send(), send(), send(), send()]);
    expect(rs.every((r) => r.status === 201)).toBe(true);
    expect(new Set(rs.map((r) => r.body.chargeId)).size).toBe(1);
    const pay = (await state(m, 'payment')).counters;
    expect(pay.chargesCommitted).toBe(1);
    expect(pay.idempotentReplays).toBe(3);
  });

  it('rejects malformed input with 4xx', async () => {
    await reset(m);
    expect((await http(`${gw}/api/orders`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(400); // no idempotency key
    expect((await order(gw, 'k', -4)).status).toBe(400);
    expect((await http(`${gw}/api/catalog/items/abc`)).status).toBe(400);
    expect((await http(`${gw}/api/catalog/items/99999`)).status).toBe(404);
    expect((await http(`${gw}/api/orders`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'x' }, body: '{bad json' })).status).toBe(400);
  });

  it('protects the admin API with the internal token', async () => {
    const r = await fetch(`${m.url('catalog')}/admin/state`);
    expect(r.status).toBe(401);
    const r2 = await fetch(`${m.url('catalog')}/admin/fault`, { method: 'POST', headers: { 'x-lab-token': 'wrong', 'content-type': 'application/json' }, body: '{"errorRate":1}' });
    expect(r2.status).toBe(401);
    // and rejects invalid fault configs even with a valid token
    await expect(m.admin('catalog', 'POST', '/fault', { errorRate: 7 })).rejects.toThrow(/400/);
    await expect(m.admin('catalog', 'POST', '/fault', { shell: 'rm -rf /' })).rejects.toThrow(/400/);
  });
});

describe('fault injection against live services', () => {
  it('injects HTTP errors that propagate through the dependency chain', async () => {
    await reset(m);
    await m.admin('payment', 'POST', '/fault', { errorRate: 1, errorStatus: 503 });
    const r = await order(gw, 'fault-err');
    expect(r.status).toBe(502); // unprotected: order fails because payment failed
    const reads = await http(`${gw}/api/catalog/items/1`);
    expect(reads.status).toBe(200); // unrelated route unaffected
    expect((await state(m, 'payment')).counters.faultErrors).toBeGreaterThan(0);
    await m.admin('payment', 'DELETE', '/fault');
    expect((await order(gw, 'fault-err-2')).status).toBe(201);
  });

  it('injects latency that the client actually observes', async () => {
    await reset(m);
    const fast = await http(`${gw}/api/catalog/items/1`);
    await m.admin('catalog', 'POST', '/fault', { latencyMs: 300 });
    const slow = await http(`${gw}/api/catalog/items/1`);
    expect(slow.ms - fast.ms).toBeGreaterThan(250);
    expect(slow.ms).toBeLessThan(1500);
    await m.admin('catalog', 'DELETE', '/fault');
  });

  it('hung requests are released when the fault is cleared (cleanup)', async () => {
    await reset(m);
    await m.admin('catalog', 'POST', '/fault', { timeoutRate: 1, hangMs: 30000 });
    const pending = http(`${gw}/api/catalog/items/2`);
    await new Promise((r) => setTimeout(r, 300));
    const mid = await m.admin<{ hung: number }>('catalog', 'GET', '/state');
    expect(mid.hung).toBeGreaterThan(0);
    await m.admin('catalog', 'DELETE', '/fault');
    const r = await pending; // answered (503) instead of waiting 30 s or timing out
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect((await m.admin<{ hung: number }>('catalog', 'GET', '/state')).hung).toBe(0);
  });

  it('bounded capacity: overload makes the queue grow and latency rise', async () => {
    await reset(m);
    // catalog capacity ~ 4 slots / 15 ms ~ 266 req/s; fire 120 at once
    const rs = await Promise.all(Array.from({ length: 120 }, (_, i) => http(`${gw}/api/catalog/items/${(i % 20) + 1}`)));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    const c = (await state(m, 'catalog')).counters;
    expect(c.maxInFlight).toBe(4);
    expect(c.maxQueueDepth).toBeGreaterThan(10);
  });
});

describe('service crash, restart and health monitoring', () => {
  it('kills a real process, detects it via health checks, and restarts it', async () => {
    await reset(m);
    const before = (await state(m, 'payment')).pid;
    await m.crash('payment', 1500);
    const r = await order(gw, 'crash-1');
    expect(r.status).toBe(502); // connection refused surfaces as a bad gateway
    await m.pollAll();
    expect(m.health().find((s) => s.name === 'payment')!.status).toBe('down');
    // wait for the supervisor to bring it back
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      await m.pollAll();
      if (m.health().find((s) => s.name === 'payment')!.status === 'up') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const h = m.health().find((s) => s.name === 'payment')!;
    expect(h.status).toBe('up');
    expect(h.restarts).toBeGreaterThanOrEqual(1);
    const after = (await state(m, 'payment')).pid;
    expect(after).not.toBe(before);
    await reset(m);
    expect((await order(gw, 'crash-2')).status).toBe(201);
  });

  it('a crash with no downtime still restarts the service (no race between kill and restart)', async () => {
    await reset(m);
    const before = (await state(m, 'catalog')).pid;
    await m.crash('catalog', 0);
    const deadline = Date.now() + 15_000;
    let up = false;
    while (Date.now() < deadline && !up) {
      await m.pollAll();
      up = m.health().find((s) => s.name === 'catalog')!.status === 'up';
      if (!up) await new Promise((r) => setTimeout(r, 200));
    }
    expect(up).toBe(true);
    expect((await state(m, 'catalog')).pid).not.toBe(before);
  });

  it('explicit service registration endpoint data is exposed by the registry', () => {
    m.register({ name: 'catalog', url: m.url('catalog'), pid: 1, startedAt: 2 });
    expect(m.registered().find((r) => r.name === 'catalog')).toMatchObject({ url: m.url('catalog') });
  });
});
