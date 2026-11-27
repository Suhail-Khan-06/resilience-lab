import { describe, expect, it } from 'vitest';
import { FaultEngine } from '../../src/faults/faultEngine.js';

describe('FaultEngine', () => {
  it('does nothing by default', () => {
    const f = new FaultEngine();
    expect(f.active).toBe(false);
    expect(f.decide()).toEqual({ latencyMs: 0, action: 'none', status: 200 });
  });

  it('injects errors at the configured rate, reproducibly for a seed', () => {
    const run = (seed: number) => {
      const f = new FaultEngine();
      f.seed(seed);
      f.apply({ errorRate: 0.3, errorStatus: 502 });
      return Array.from({ length: 2000 }, () => f.decide().action);
    };
    const a = run(9);
    expect(a).toEqual(run(9));
    expect(a).not.toEqual(run(10));
    const rate = a.filter((x) => x === 'error').length / a.length;
    expect(rate).toBeGreaterThan(0.26);
    expect(rate).toBeLessThan(0.34);
  });

  it('adds latency within the jitter bounds', () => {
    const f = new FaultEngine();
    f.apply({ latencyMs: 100, latencyJitterMs: 30 });
    const ds = Array.from({ length: 500 }, () => f.decide().latencyMs);
    expect(Math.min(...ds)).toBeGreaterThanOrEqual(70);
    expect(Math.max(...ds)).toBeLessThanOrEqual(130);
  });

  it('clear() restores the fault-free state and releases every hung request', async () => {
    const f = new FaultEngine();
    f.apply({ timeoutRate: 1, hangMs: 60_000 });
    expect(f.decide().action).toBe('hang');
    let released = 0;
    const hangs = [f.hang(() => undefined).then(() => released++), f.hang(() => undefined).then(() => released++)];
    expect(f.hungCount).toBe(2);
    f.clear();
    await Promise.all(hangs);
    expect(released).toBe(2);
    expect(f.hungCount).toBe(0);
    expect(f.active).toBe(false);
  });

  it('releases a hung request when the client disconnects', async () => {
    const f = new FaultEngine();
    f.apply({ hangMs: 60_000 });
    let close: () => void = () => undefined;
    const p = f.hang((cb) => (close = cb));
    close();
    await p;
    expect(f.hungCount).toBe(0);
  });
});
