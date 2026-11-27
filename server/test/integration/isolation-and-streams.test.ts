import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startControlPlane, type RunningServer } from '../../src/server.js';
import type { ExperimentResult } from '../../src/shared/types.js';

const ADMIN = 'operator-secret-0123456789';
const quick = { baselineSec: 2, faultSec: 2, recoverySec: 2, baseRps: 8, faultRps: 8 };

describe('public deployment: experiments are isolated between visitors', () => {
  let s: RunningServer;
  let base: string;
  beforeAll(async () => {
    s = await startControlPlane({ PORT: '0', HOST: '127.0.0.1', LAB_PROFILE: 'public', LAB_INTERNAL_TOKEN: 'iso-test-token-0123456789', LAB_ADMIN_TOKEN: ADMIN, STATIC_DIR: '' });
    base = `http://127.0.0.1:${s.port}`;
  });
  afterAll(async () => {
    await s.shutdown();
  });

  const send = (method: string, path: string, headers: Record<string, string> = {}, body: unknown = {}) =>
    fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: method === 'GET' ? undefined : JSON.stringify(body) });
  const get = async <T = any>(path: string) => (await fetch(base + path)).json() as Promise<T>;
  const issuedTokens: string[] = []; // capabilities handed out so far, by experiment order
  const start = async (): Promise<{ id: string; ownerToken: string }> => {
    const r = await send('POST', '/api/experiments', {}, { scenarioId: 'payment-outage', mode: 'protected', params: quick });
    expect(r.status).toBe(202);
    const body = (await r.json()) as { id: string; ownerToken: string };
    issuedTokens.push(body.ownerToken);
    return body;
  };
  async function waitDone(id: string): Promise<ExperimentResult> {
    for (let i = 0; i < 200; i++) {
      const e = await get<ExperimentResult>(`/api/experiments/${id}`);
      if (e.status !== 'running') return e;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('experiment did not finish');
  }

  it('advertises the isolation policy to the UI', async () => {
    const cfg = await get<any>('/api/config');
    expect(cfg.profile.requireOwnerToken).toBe(true);
    expect(cfg.profile.globalControls).toBe(false);
  });

  it("an unrelated visitor cannot cancel, reset or restart anything while another visitor's experiment runs", async () => {
    const a = await start(); // visitor A
    expect(a.ownerToken.length).toBeGreaterThanOrEqual(24);
    // the capability is never exposed through any read endpoint
    const reads = JSON.stringify([await get(`/api/experiments/${a.id}`), await get('/api/experiments'), await get('/api/state')]);
    expect(reads).not.toContain(a.ownerToken);
    await new Promise((r) => setTimeout(r, 1500));

    // visitor B: no token, a wrong token, a token-shaped guess, a cross-origin attempt with A's real token
    expect((await send('POST', `/api/experiments/${a.id}/cancel`)).status).toBe(403);
    expect((await send('POST', `/api/experiments/${a.id}/cancel`, { 'x-experiment-token': 'not-the-token' })).status).toBe(403);
    expect((await send('POST', `/api/experiments/${a.id}/cancel`, { 'x-experiment-token': a.ownerToken.split('').reverse().join('') })).status).toBe(403);
    expect((await send('POST', `/api/experiments/${a.id}/cancel`, { 'x-experiment-token': a.ownerToken, origin: 'https://evil.example' })).status).toBe(403);
    expect((await send('POST', `/api/experiments/${a.id}/cancel`, { 'x-admin-token': 'wrong-operator-token-xxxxxxxx' })).status).toBe(403);
    // global operations are refused for visitors (also with a wrong operator token)
    expect((await send('POST', '/api/reset')).status).toBe(403);
    expect((await send('POST', '/api/reset', { 'x-admin-token': 'wrong-operator-token-xxxxxxxx' })).status).toBe(403);
    for (const svc of ['payment', 'gateway', 'catalog', 'order']) expect((await send('POST', `/api/services/${svc}/restart`)).status).toBe(403);

    // A's experiment was not disturbed: still running, then completes normally with every service restored
    expect((await get<any>('/api/state')).active?.id).toBe(a.id);
    const done = await waitDone(a.id);
    expect(done.status).toBe('completed');
    expect(done.runs[0]!.status).toBe('completed');
    expect(done.runs[0]!.overall.total).toBeGreaterThan(30);
    await s.manager.pollAll();
    expect(s.manager.health().every((h) => h.status === 'up')).toBe(true);
  });

  it('the owner can cancel with the capability; it stops working once the experiment has ended', async () => {
    const c = await start();
    await new Promise((r) => setTimeout(r, 1200));
    expect((await send('POST', `/api/experiments/${c.id}/cancel`, { 'x-experiment-token': c.ownerToken })).status).toBe(202);
    const done = await waitDone(c.id);
    expect(done.status).toBe('cancelled');
    // replaying the token afterwards is useless
    expect((await send('POST', `/api/experiments/${c.id}/cancel`, { 'x-experiment-token': c.ownerToken })).status).toBe(403);
  });

  it("a capability issued for one experiment cannot cancel a different experiment", async () => {
    const earlier = issuedTokens[0]!; // visitor A's real token, issued for an experiment that already finished
    const next = await start(); // another visitor's experiment
    expect(next.ownerToken).not.toBe(earlier);
    expect((await send('POST', `/api/experiments/${next.id}/cancel`, { 'x-experiment-token': earlier })).status).toBe(403);
    expect((await get<any>('/api/state')).active?.id).toBe(next.id); // still running
    // clean up with the operator capability, the only global authority
    expect((await send('POST', `/api/experiments/${next.id}/cancel`, { 'x-admin-token': ADMIN })).status).toBe(202);
    expect((await waitDone(next.id)).status).toBe('cancelled');
  });

  it('the operator (LAB_ADMIN_TOKEN) can still perform global reset when idle', async () => {
    const r = await send('POST', '/api/reset', { 'x-admin-token': ADMIN });
    expect(r.status).toBe(200);
    await s.manager.pollAll();
    expect(s.manager.health().every((h) => h.status === 'up')).toBe(true);
  });
});

describe('SSE connection tracking cleans up after disconnects', () => {
  let s: RunningServer;
  let base: string;
  beforeAll(async () => {
    s = await startControlPlane({ PORT: '0', HOST: '127.0.0.1', LAB_PROFILE: 'local', LAB_INTERNAL_TOKEN: 'sse-test-token-0123456789', STATIC_DIR: '' });
    base = `http://127.0.0.1:${s.port}`;
  });
  afterAll(async () => {
    await s.shutdown();
  });

  async function open(): Promise<{ ctrl: AbortController; status: number }> {
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/stream`, { signal: ctrl.signal });
    if (res.status === 200) {
      const reader = res.body!.getReader();
      await reader.read(); // first frame ("hello") proves the handler registered the client
    } else {
      await res.arrayBuffer();
    }
    return { ctrl, status: res.status };
  }
  async function settle(pred: () => boolean, ms = 5000): Promise<void> {
    const end = Date.now() + ms;
    while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  }

  it('removes the client, both timers, the orchestrator listener and the per-IP entry on disconnect', async () => {
    const before = s.streamStats();
    expect(before).toMatchObject({ clients: 0, ipEntries: 0, timers: 0 });
    const conns = await Promise.all([open(), open(), open(), open()]);
    expect(conns.every((c) => c.status === 200)).toBe(true);
    const during = s.streamStats();
    expect(during.clients).toBe(4);
    expect(during.ipEntries).toBe(1); // one client address
    expect(during.timers).toBe(8); // keep-alive + health timer per connection
    expect(during.listeners).toBe(before.listeners + 4);

    for (const c of conns) c.ctrl.abort();
    await settle(() => s.streamStats().clients === 0);
    expect(s.streamStats()).toEqual({ clients: 0, ipEntries: 0, timers: 0, listeners: before.listeners });
  });

  it('enforces the per-address cap without leaking entries for refused connections, and fully recovers', async () => {
    const accepted: AbortController[] = [];
    for (let i = 0; i < 6; i++) {
      const c = await open();
      expect(c.status).toBe(200);
      accepted.push(c.ctrl);
    }
    const refused = await open();
    expect(refused.status).toBe(429);
    expect(s.streamStats()).toMatchObject({ clients: 6, ipEntries: 1, timers: 12 });
    accepted.pop()!.abort(); // free one slot
    await settle(() => s.streamStats().clients === 5);
    expect(s.streamStats()).toMatchObject({ clients: 5, ipEntries: 1, timers: 10 });
    const reuse = await open(); // the freed slot is reusable
    expect(reuse.status).toBe(200);
    accepted.push(reuse.ctrl);
    for (const c of accepted) c.abort();
    await settle(() => s.streamStats().clients === 0);
    expect(s.streamStats()).toMatchObject({ clients: 0, ipEntries: 0, timers: 0 });
  });

  it('server-initiated disconnects (shutdown / dropped sockets) also clean everything up', async () => {
    const base0 = s.streamStats();
    const conns = await Promise.all([open(), open(), open()]);
    expect(conns.every((c) => c.status === 200)).toBe(true);
    expect(s.streamStats().clients).toBe(3);
    s.server.closeAllConnections(); // the server side drops every socket
    await settle(() => s.streamStats().clients === 0);
    expect(s.streamStats()).toEqual({ clients: 0, ipEntries: 0, timers: 0, listeners: base0.listeners });
    for (const c of conns) c.ctrl.abort();
  });
});
