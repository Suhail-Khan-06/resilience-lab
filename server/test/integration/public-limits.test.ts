import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startControlPlane, type RunningServer } from '../../src/server.js';

let s: RunningServer;
let base: string;
beforeAll(async () => {
  s = await startControlPlane({ PORT: '0', HOST: '127.0.0.1', LAB_PROFILE: 'public', LAB_INTERNAL_TOKEN: 'pub-test-token', STATIC_DIR: '' });
  base = `http://127.0.0.1:${s.port}`;
});
afterAll(async () => {
  await s.shutdown();
});

const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('public deployment profile', () => {
  it('advertises scaled, bounded limits and scenario defaults inside them', async () => {
    const cfg = (await (await fetch(`${base}/api/config`)).json()) as any;
    expect(cfg.profile.name).toBe('public');
    expect(cfg.profile.maxRps).toBeLessThanOrEqual(80);
    expect(cfg.profile.maxRepeats).toBe(1);
    for (const sc of cfg.scenarios) {
      expect(sc.defaults.baseRps).toBeLessThanOrEqual(cfg.profile.maxRps);
      expect(sc.defaults.faultRps).toBeLessThanOrEqual(cfg.profile.maxRps);
    }
    expect((await (await fetch(`${base}/healthz`)).json()) as any).toMatchObject({ status: 'ok', profile: 'public' });
  });

  it('refuses requests above the public limits', async () => {
    const cases: Array<[string, unknown]> = [
      ['rps', { scenarioId: 'traffic-surge', mode: 'compare', params: { faultRps: 500 } }],
      ['concurrency', { scenarioId: 'traffic-surge', mode: 'compare', params: { maxInFlight: 400 } }],
      ['duration', { scenarioId: 'payment-outage', mode: 'compare', params: { faultSec: 40 } }],
      ['repeats', { scenarioId: 'payment-outage', mode: 'compare', repeats: 3 }],
      ['retries', { scenarioId: 'payment-outage', mode: 'protected', mechanisms: { retries: { maxRetries: 9 } } }],
      ['timeout', { scenarioId: 'payment-outage', mode: 'protected', mechanisms: { timeoutMs: 60000 } }],
    ];
    for (const [name, body] of cases) {
      const r = await post('/api/experiments', body);
      expect(r.status, name).toBe(400);
    }
  });

  it('rate limits experiment starts per client', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await post('/api/experiments', { scenarioId: 'bad' })).status);
    // the budget (6/min) is shared with the previous test's requests, so some 429s are guaranteed;
    // nothing is ever accepted (every body is invalid) and the limiter answers 429, never 5xx
    expect(statuses.filter((x) => x === 429).length).toBeGreaterThan(0);
    expect(statuses.every((x) => x === 400 || x === 429)).toBe(true);
  });
});
