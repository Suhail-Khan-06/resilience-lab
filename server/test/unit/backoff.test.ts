import { describe, expect, it } from 'vitest';
import { backoffDelayMs, isRetryEligible, isRetryableFailure, RetryBudget } from '../../src/resilience/backoff.js';
import { deriveSeed, mulberry32 } from '../../src/resilience/rng.js';

describe('exponential backoff with jitter', () => {
  it('doubles each retry and respects the cap (no jitter)', () => {
    const cfg = { baseMs: 100, capMs: 500, jitter: 'none' as const };
    const rng = mulberry32(1);
    expect([0, 1, 2, 3, 4].map((i) => backoffDelayMs(i, cfg, rng))).toEqual([100, 200, 400, 500, 500]);
  });

  it('full jitter stays within [0, ceiling] and actually varies', () => {
    const cfg = { baseMs: 100, capMs: 1000, jitter: 'full' as const };
    const rng = mulberry32(42);
    const delays = Array.from({ length: 200 }, () => backoffDelayMs(2, cfg, rng)); // ceiling 400
    expect(Math.max(...delays)).toBeLessThanOrEqual(400);
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(0);
    expect(new Set(delays.map((d) => Math.round(d))).size).toBeGreaterThan(50);
    const mean = delays.reduce((a, b) => a + b, 0) / delays.length;
    expect(mean).toBeGreaterThan(150);
    expect(mean).toBeLessThan(250); // ~200 for uniform(0,400)
  });

  it('is reproducible for a given seed', () => {
    const cfg = { baseMs: 50, capMs: 400, jitter: 'full' as const };
    const a = Array.from({ length: 5 }, (_, i) => backoffDelayMs(i, cfg, mulberry32(7)));
    const b = Array.from({ length: 5 }, (_, i) => backoffDelayMs(i, cfg, mulberry32(7)));
    expect(a).toEqual(b);
  });

  it('baseMs = 0 means immediate retries (naive configuration)', () => {
    expect(backoffDelayMs(3, { baseMs: 0, capMs: 0, jitter: 'none' }, mulberry32(1))).toBe(0);
  });

  it('does not overflow for huge retry indexes', () => {
    const d = backoffDelayMs(10_000, { baseMs: 10, capMs: 0, jitter: 'none' }, mulberry32(1));
    expect(Number.isFinite(d)).toBe(true);
  });
});

describe('retry eligibility', () => {
  it('retries idempotent methods', () => {
    for (const m of ['GET', 'HEAD', 'PUT', 'DELETE', 'get']) expect(isRetryEligible(m, false)).toBe(true);
  });
  it('never retries POST/PATCH without an idempotency key', () => {
    expect(isRetryEligible('POST', false)).toBe(false);
    expect(isRetryEligible('PATCH', false)).toBe(false);
  });
  it('retries POST when an idempotency key is present', () => {
    expect(isRetryEligible('POST', true)).toBe(true);
  });
  it('only transient failures are retryable', () => {
    expect(isRetryableFailure('timeout')).toBe(true);
    expect(isRetryableFailure('connect')).toBe(true);
    expect(isRetryableFailure('http_5xx', 503)).toBe(true);
    expect(isRetryableFailure('http_4xx', 404)).toBe(false);
    expect(isRetryableFailure('circuit_open')).toBe(false);
    expect(isRetryableFailure('bulkhead_full')).toBe(false);
  });
});

describe('RetryBudget', () => {
  it('caps retries to a fraction of first attempts', () => {
    const b = new RetryBudget(0.2, 50, 0);
    let retries = 0;
    for (let i = 0; i < 100; i++) {
      b.deposit();
      if (b.tryWithdraw()) retries++;
    }
    expect(retries).toBe(20);
  });
  it('never exceeds its maximum balance', () => {
    const b = new RetryBudget(1, 10, 0);
    for (let i = 0; i < 1000; i++) b.deposit();
    expect(b.available()).toBe(10);
  });
});

describe('seeded rng', () => {
  it('produces the same sequence per seed and different sequences across seeds', () => {
    const a = mulberry32(1);
    const b = mulberry32(1);
    const c = mulberry32(2);
    const sa = Array.from({ length: 5 }, a);
    expect(sa).toEqual(Array.from({ length: 5 }, b));
    expect(sa).not.toEqual(Array.from({ length: 5 }, c));
    expect(sa.every((x) => x >= 0 && x < 1)).toBe(true);
  });
  it('derives stable, distinct sub-seeds', () => {
    expect(deriveSeed(5, 'a')).toBe(deriveSeed(5, 'a'));
    expect(deriveSeed(5, 'a')).not.toBe(deriveSeed(5, 'b'));
  });
});
