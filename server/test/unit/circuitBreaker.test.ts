import { describe, expect, it } from 'vitest';
import { CircuitBreaker } from '../../src/resilience/circuitBreaker.js';
import type { BreakerConfig, BreakerState } from '../../src/shared/types.js';

const cfg: BreakerConfig = { windowSize: 10, minimumCalls: 5, failureRateThreshold: 0.5, openMs: 1000, halfOpenMaxCalls: 2, halfOpenSuccessThreshold: 2 };

function setup(over: Partial<BreakerConfig> = {}) {
  let now = 0;
  const cb = new CircuitBreaker({ ...cfg, ...over }, () => now);
  const log: Array<[BreakerState, BreakerState]> = [];
  cb.onTransition((f, t) => log.push([f, t]));
  const call = (ok: boolean) => {
    const p = cb.tryAcquire();
    if (!p.allowed) return false;
    if (ok) cb.recordSuccess(p);
    else cb.recordFailure(p);
    return true;
  };
  return { cb, log, call, advance: (ms: number) => (now += ms) };
}

describe('CircuitBreaker', () => {
  it('stays closed below minimumCalls even if every call fails', () => {
    const { cb, call } = setup();
    for (let i = 0; i < 4; i++) call(false);
    expect(cb.getState()).toBe('closed');
  });

  it('opens when failure rate >= threshold over at least minimumCalls', () => {
    const { cb, call, log } = setup();
    for (let i = 0; i < 5; i++) call(false);
    expect(cb.getState()).toBe('open');
    expect(log).toEqual([['closed', 'open']]);
  });

  it('does not open when failures stay below the threshold', () => {
    const { cb, call } = setup();
    for (let i = 0; i < 10; i++) call(i % 3 !== 0); // ~30% failures
    expect(cb.getState()).toBe('closed');
  });

  it('rejects calls while open, without admitting them', () => {
    const { cb, call } = setup();
    for (let i = 0; i < 5; i++) call(false);
    expect(call(true)).toBe(false);
    expect(cb.tryAcquire().allowed).toBe(false);
  });

  it('moves to half_open after openMs and limits concurrent probes', () => {
    const { cb, advance } = setup();
    for (let i = 0; i < 5; i++) {
      const p = cb.tryAcquire();
      cb.recordFailure(p);
    }
    advance(999);
    expect(cb.getState()).toBe('open');
    advance(1);
    expect(cb.getState()).toBe('half_open');
    const a = cb.tryAcquire();
    const b = cb.tryAcquire();
    const c = cb.tryAcquire();
    expect(a).toEqual({ allowed: true, probe: true });
    expect(b.allowed).toBe(true);
    expect(c.allowed).toBe(false); // halfOpenMaxCalls = 2
  });

  it('closes after enough successful probes and clears the failure window', () => {
    const { cb, advance, log, call } = setup();
    for (let i = 0; i < 5; i++) call(false);
    advance(1000);
    expect(call(true)).toBe(true);
    expect(cb.getState()).toBe('half_open');
    expect(call(true)).toBe(true);
    expect(cb.getState()).toBe('closed');
    expect(log.map((l) => l.join('>'))).toEqual(['closed>open', 'open>half_open', 'half_open>closed']);
    expect(cb.failureRate()).toBe(0);
    // old failures must not immediately re-open it
    call(false);
    expect(cb.getState()).toBe('closed');
  });

  it('re-opens on a failed probe and restarts the open timer', () => {
    const { cb, advance, call } = setup();
    for (let i = 0; i < 5; i++) call(false);
    advance(1000);
    expect(cb.getState()).toBe('half_open');
    call(false);
    expect(cb.getState()).toBe('open');
    advance(500);
    expect(cb.getState()).toBe('open'); // timer restarted at the re-open
    advance(500);
    expect(cb.getState()).toBe('half_open');
  });

  it('uses a sliding window: old failures age out', () => {
    const { cb, call } = setup({ windowSize: 10, minimumCalls: 10, failureRateThreshold: 0.5 });
    for (let i = 0; i < 4; i++) call(false); // 4 failures
    for (let i = 0; i < 10; i++) call(true); // pushes them out of the window
    expect(cb.failureRate()).toBe(0);
    for (let i = 0; i < 4; i++) call(false);
    expect(cb.getState()).toBe('closed'); // 4/10 < 50%
  });

  it('ignores stale outcomes recorded after a transition', () => {
    const { cb, advance } = setup();
    const slow = cb.tryAcquire(); // a call admitted while closed and still in flight
    for (let i = 0; i < 5; i++) cb.recordFailure(cb.tryAcquire());
    expect(cb.getState()).toBe('open');
    cb.recordSuccess(slow); // must not corrupt state
    expect(cb.getState()).toBe('open');
    advance(1000);
    expect(cb.getState()).toBe('half_open');
  });

  it('validates configuration', () => {
    expect(() => new CircuitBreaker({ ...cfg, minimumCalls: 11 })).toThrow();
    expect(() => new CircuitBreaker({ ...cfg, failureRateThreshold: 0 })).toThrow();
  });
});
