import { describe, expect, it } from 'vitest';
import { TokenBucket } from '../../src/resilience/tokenBucket.js';

function bucket(capacity: number, rate: number) {
  let now = 0;
  const b = new TokenBucket({ capacity, refillPerSec: rate, clock: () => now });
  return { b, advance: (ms: number) => (now += ms) };
}

describe('TokenBucket', () => {
  it('allows an initial burst up to capacity and then rejects', () => {
    const { b } = bucket(5, 1);
    const results = Array.from({ length: 8 }, () => b.tryRemove());
    expect(results.filter(Boolean)).toHaveLength(5);
    expect(results.slice(5).every((r) => r === false)).toBe(true);
  });

  it('refills at the configured rate', () => {
    const { b, advance } = bucket(10, 10); // 10 tokens/s
    for (let i = 0; i < 10; i++) b.tryRemove();
    expect(b.tryRemove()).toBe(false);
    advance(100); // +1 token
    expect(b.tryRemove()).toBe(true);
    expect(b.tryRemove()).toBe(false);
    advance(500); // +5 tokens
    expect(Math.floor(b.available())).toBe(5);
  });

  it('never exceeds capacity however long it idles', () => {
    const { b, advance } = bucket(3, 100);
    advance(60_000);
    expect(b.available()).toBe(3);
  });

  it('removes n tokens atomically or none at all', () => {
    const { b } = bucket(4, 1);
    expect(b.tryRemove(5)).toBe(false);
    expect(b.available()).toBe(4);
    expect(b.tryRemove(4)).toBe(true);
    expect(b.tryRemove(1)).toBe(false);
  });

  it('sustained admission rate converges to the refill rate', () => {
    const { b, advance } = bucket(1, 50); // 50/s, burst of 1
    let admitted = 0;
    for (let ms = 0; ms < 10_000; ms += 5) {
      advance(5);
      // offered rate: 200 req/s (one request every 5 ms)
      if (b.tryRemove()) admitted++;
    }
    // 10 s at 50/s = 500 (+/- the initial token)
    expect(admitted).toBeGreaterThanOrEqual(498);
    expect(admitted).toBeLessThanOrEqual(502);
  });

  it('rejects invalid configuration', () => {
    expect(() => new TokenBucket({ capacity: 0, refillPerSec: 1 })).toThrow();
    expect(() => new TokenBucket({ capacity: 1, refillPerSec: 0 })).toThrow();
  });
});
