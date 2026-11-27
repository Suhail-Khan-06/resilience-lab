import { describe, expect, it } from 'vitest';
import { ResilientClient } from '../../src/resilience/resilientClient.js';
import { mulberry32 } from '../../src/resilience/rng.js';
import type { DownstreamPolicy } from '../../src/shared/types.js';

type FakeResponse = { status: number; headers?: Record<string, string>; body?: unknown } | 'hang' | 'refuse';

/** fetch stand-in that replays a script and records every attempt. */
function fakeFetch(script: FakeResponse[]) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: String(init.method), headers: (init.headers ?? {}) as Record<string, string> });
    const step = script[Math.min(calls.length - 1, script.length - 1)]!;
    if (step === 'refuse') throw new TypeError('fetch failed');
    if (step === 'hang') {
      return new Promise((_res, rej) => {
        init.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'TimeoutError' })));
      });
    }
    return new Response(JSON.stringify(step.body ?? { ok: step.status < 400 }), { status: step.status, headers: step.headers });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const base: DownstreamPolicy = { timeoutMs: 200, retry: null, breaker: null, bulkhead: null };
const retry = (over: Partial<NonNullable<DownstreamPolicy['retry']>> = {}) => ({ maxRetries: 2, baseMs: 1, capMs: 5, jitter: 'none' as const, budgetRatio: null, ...over });
const make = (policy: DownstreamPolicy, script: FakeResponse[]) => {
  const f = fakeFetch(script);
  const client = new ResilientClient('svc', 'http://x', policy, { rng: mulberry32(1), fetchImpl: f.impl });
  return { client, calls: f.calls };
};

describe('ResilientClient', () => {
  it('returns success without retrying', async () => {
    const { client, calls } = make({ ...base, retry: retry() }, [{ status: 200 }]);
    const r = await client.call({ method: 'GET', path: '/a' });
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(r.retries).toBe(0);
  });

  it('retry exhaustion: makes exactly 1 + maxRetries attempts, then reports the failure', async () => {
    const { client, calls } = make({ ...base, retry: retry({ maxRetries: 3 }) }, [{ status: 503 }]);
    const r = await client.call({ method: 'GET', path: '/a' });
    expect(calls).toHaveLength(4);
    expect(r).toMatchObject({ ok: false, kind: 'http_5xx', attempts: 4, retries: 3 });
    expect(client.counters.retries).toBe(3);
  });

  it('stops retrying as soon as an attempt succeeds', async () => {
    const { client, calls } = make({ ...base, retry: retry({ maxRetries: 5 }) }, [{ status: 503 }, { status: 503 }, { status: 200 }]);
    const r = await client.call({ method: 'GET', path: '/a' });
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(3);
  });

  it('does NOT retry a non-idempotent POST without an idempotency key', async () => {
    const { client, calls } = make({ ...base, retry: retry() }, [{ status: 503 }]);
    const r = await client.call({ method: 'POST', path: '/charge', body: { a: 1 } });
    expect(calls).toHaveLength(1);
    expect(r.retries).toBe(0);
  });

  it('retries a POST that carries an idempotency key and forwards the key on every attempt', async () => {
    const { client, calls } = make({ ...base, retry: retry({ maxRetries: 2 }) }, [{ status: 503 }, { status: 503 }, { status: 201 }]);
    const r = await client.call({ method: 'POST', path: '/charge', body: {}, idempotencyKey: 'k-1' });
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((c) => c.headers['idempotency-key']))).toEqual(new Set(['k-1']));
  });

  it('does not retry 4xx responses', async () => {
    const { client, calls } = make({ ...base, retry: retry() }, [{ status: 404 }]);
    const r = await client.call({ method: 'GET', path: '/a' });
    expect(calls).toHaveLength(1);
    expect(r.kind).toBe('http_4xx');
  });

  it('retries connection errors', async () => {
    const { client, calls } = make({ ...base, retry: retry({ maxRetries: 1 }) }, ['refuse', { status: 200 }]);
    const r = await client.call({ method: 'GET', path: '/a' });
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('enforces the request timeout', async () => {
    const { client } = make({ ...base, timeoutMs: 60 }, ['hang']);
    const t0 = performance.now();
    const r = await client.call({ method: 'GET', path: '/slow' });
    const elapsed = performance.now() - t0;
    expect(r.kind).toBe('timeout');
    expect(elapsed).toBeGreaterThanOrEqual(55);
    expect(elapsed).toBeLessThan(400);
    expect(client.counters.timeouts).toBe(1);
  });

  it('applies exponential backoff between attempts', async () => {
    const { client } = make({ ...base, retry: retry({ maxRetries: 2, baseMs: 40, capMs: 1000 }) }, [{ status: 503 }]);
    const t0 = performance.now();
    await client.call({ method: 'GET', path: '/a' });
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(40 + 80 - 5); // 40 ms then 80 ms
    expect(elapsed).toBeLessThan(400);
  });

  it('retry budget stops a retry storm', async () => {
    const { client, calls } = make({ ...base, retry: retry({ maxRetries: 3, budgetRatio: 0.1 }) }, [{ status: 503 }]);
    for (let i = 0; i < 50; i++) await client.call({ method: 'GET', path: '/a' });
    // without a budget this would be 200 attempts; initial balance 5 + 50 * 0.1 = 10 retries at most
    expect(calls.length).toBeLessThanOrEqual(50 + 10);
    expect(client.counters.retriesDeniedByBudget).toBeGreaterThan(0);
  });

  it('circuit breaker opens and then rejects without calling downstream', async () => {
    const policy: DownstreamPolicy = { ...base, breaker: { windowSize: 6, minimumCalls: 4, failureRateThreshold: 0.5, openMs: 10_000, halfOpenMaxCalls: 1, halfOpenSuccessThreshold: 1 } };
    const transitions: string[] = [];
    const f = fakeFetch([{ status: 503 }]);
    const client = new ResilientClient('svc', 'http://x', policy, { rng: mulberry32(1), fetchImpl: f.impl, onBreakerTransition: (_t, from, to) => transitions.push(`${from}>${to}`) });
    for (let i = 0; i < 4; i++) await client.call({ method: 'GET', path: '/a' });
    expect(client.breakerState()).toBe('open');
    const before = f.calls.length;
    const r = await client.call({ method: 'GET', path: '/a' });
    expect(r.kind).toBe('circuit_open');
    expect(f.calls.length).toBe(before); // nothing was sent
    expect(client.counters.breakerRejections).toBe(1);
    expect(transitions).toEqual(['closed>open']);
  });

  it('bulkhead caps concurrent calls and rejects overflow fast', async () => {
    let active = 0;
    let peak = 0;
    const impl = (async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 40));
      active--;
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const client = new ResilientClient('svc', 'http://x', { ...base, bulkhead: { maxConcurrent: 3, maxQueue: 0 } }, { rng: mulberry32(1), fetchImpl: impl });
    const results = await Promise.all(Array.from({ length: 10 }, () => client.call({ method: 'GET', path: '/a' })));
    expect(peak).toBeLessThanOrEqual(3);
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(results.filter((r) => r.kind === 'bulkhead_full')).toHaveLength(7);
  });

  it('propagates a downstream rejection marker without retrying it', async () => {
    const { client, calls } = make({ ...base, retry: retry() }, [{ status: 503, headers: { 'x-rejected-by': 'circuit_breaker' } }]);
    const r = await client.call({ method: 'GET', path: '/a' });
    expect(calls).toHaveLength(1);
    expect(r).toMatchObject({ kind: 'circuit_open', remote: true });
  });
});
