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
    expect(a).toMatchObject({ allowed: true, probe: true });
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

// ---------------------------------------------------------------------------------------------------------
// Generation-aware permits: outcomes from an earlier breaker generation must never affect the current one.
// All tests are deterministic (injected clock, no timers).
// ---------------------------------------------------------------------------------------------------------
describe('CircuitBreaker generations (stale outcomes)', () => {
  const cfg2: BreakerConfig = { windowSize: 6, minimumCalls: 4, failureRateThreshold: 0.5, openMs: 1000, halfOpenMaxCalls: 2, halfOpenSuccessThreshold: 2 };
  function make(over: Partial<BreakerConfig> = {}) {
    let now = 0;
    const cb = new CircuitBreaker({ ...cfg2, ...over }, () => now);
    const log: string[] = [];
    cb.onTransition((f, t) => log.push(`${f}>${t}`));
    const trip = () => {
      for (let i = 0; i < 4; i++) {
        const p = cb.tryAcquire();
        cb.recordFailure(p);
      }
    };
    return { cb, log, trip, advance: (ms: number) => (now += ms) };
  }

  it('every transition and reset advances the generation; permits carry the generation they were issued in', () => {
    const { cb, trip, advance } = make();
    const g0 = cb.generation;
    const p0 = cb.tryAcquire();
    expect(p0).toMatchObject({ allowed: true, probe: false, generation: g0 });
    trip(); // closed -> open
    expect(cb.generation).toBe(g0 + 1);
    advance(1000);
    expect(cb.getState()).toBe('half_open'); // open -> half_open
    expect(cb.generation).toBe(g0 + 2);
    cb.reset();
    expect(cb.generation).toBe(g0 + 3);
  });

  it('a closed-state call that outlives a whole open/recovery cycle cannot touch the new window', () => {
    const { cb, trip, advance, log } = make();
    const slow = cb.tryAcquire(); // admitted in the first closed generation, still in flight
    trip(); // -> open
    advance(1000);
    for (let i = 0; i < 2; i++) {
      const p = cb.tryAcquire(); // two probes
      cb.recordSuccess(p);
    }
    expect(cb.getState()).toBe('closed'); // new closed generation, empty window
    expect(cb.failureRate()).toBe(0);
    // the old call now fails, repeatedly (it would have counted as 1 failure of 1 call each time)
    for (let i = 0; i < 6; i++) cb.recordFailure(slow);
    expect(cb.failureRate()).toBe(0);
    expect(cb.getState()).toBe('closed');
    expect(log).toEqual(['closed>open', 'open>half_open', 'half_open>closed']);
    // a stale SUCCESS must not dilute the failure window either
    const fresh = [cb.tryAcquire(), cb.tryAcquire(), cb.tryAcquire(), cb.tryAcquire()];
    for (const p of fresh) cb.recordFailure(p);
    expect(cb.getState()).toBe('open'); // 4/4 failures in the current generation opened it
  });

  it('a stale closed-state SUCCESS does not mask real failures in the new generation', () => {
    const { cb, trip, advance } = make();
    const slow = cb.tryAcquire();
    trip();
    advance(1000);
    for (let i = 0; i < 2; i++) cb.recordSuccess(cb.tryAcquire());
    expect(cb.getState()).toBe('closed');
    for (let i = 0; i < 3; i++) cb.recordFailure(cb.tryAcquire()); // 3 failures, below minimumCalls
    for (let i = 0; i < 50; i++) cb.recordSuccess(slow); // would flush the window if it were counted
    expect(cb.failureRate()).toBe(1); // 3/3 still
    cb.recordFailure(cb.tryAcquire()); // 4th real failure
    expect(cb.getState()).toBe('open');
  });

  it('a stale SUCCESSFUL probe from an earlier half-open cycle cannot close the breaker', () => {
    const { cb, trip, advance, log } = make({ halfOpenSuccessThreshold: 1 });
    trip();
    advance(1000);
    const oldProbe = cb.tryAcquire(); // half-open cycle #1 probe, slow
    expect(oldProbe).toMatchObject({ probe: true });
    cb.recordFailure(cb.tryAcquire()); // another probe fails -> re-open
    expect(cb.getState()).toBe('open');
    advance(1000);
    expect(cb.getState()).toBe('half_open'); // cycle #2
    cb.recordSuccess(oldProbe); // arrives late, from cycle #1
    expect(cb.getState()).toBe('half_open'); // must NOT close
    expect(log).toEqual(['closed>open', 'open>half_open', 'half_open>open', 'open>half_open']);
  });

  it('a stale FAILED probe cannot re-open a breaker that is probing in a later cycle', () => {
    const { cb, trip, advance } = make({ halfOpenSuccessThreshold: 2 });
    trip();
    advance(1000);
    const oldProbe = cb.tryAcquire(); // cycle #1
    cb.recordFailure(cb.tryAcquire()); // re-open
    advance(1000); // cycle #2
    const probeA = cb.tryAcquire();
    cb.recordSuccess(probeA); // 1 of 2 successes
    cb.recordFailure(oldProbe); // stale: ignored
    expect(cb.getState()).toBe('half_open');
    cb.recordSuccess(cb.tryAcquire()); // 2 of 2 -> closed
    expect(cb.getState()).toBe('closed');
  });

  it('stale probes do not consume or release probe slots of the current half-open generation', () => {
    const { cb, trip, advance } = make({ halfOpenMaxCalls: 2, halfOpenSuccessThreshold: 2 });
    trip();
    advance(1000);
    const stale1 = cb.tryAcquire();
    const stale2 = cb.tryAcquire();
    cb.recordFailure(stale1); // re-open; stale2 is now outstanding from the old cycle
    advance(1000); // new half-open cycle, 2 fresh probe slots
    cb.recordSuccess(stale2); // stale: must not free a slot or count as a success
    cb.recordFailure(stale2);
    const a = cb.tryAcquire();
    const b = cb.tryAcquire();
    expect(a.allowed && b.allowed).toBe(true);
    expect(cb.tryAcquire().allowed).toBe(false); // exactly halfOpenMaxCalls slots, not more
  });

  it('reset() invalidates every outstanding permit and restores a clean closed breaker', () => {
    const { cb, trip, advance } = make();
    const closedPermit = cb.tryAcquire();
    trip();
    advance(1000);
    const probe = cb.tryAcquire();
    cb.reset();
    expect(cb.getState()).toBe('closed');
    expect(cb.failureRate()).toBe(0);
    cb.recordFailure(closedPermit);
    cb.recordFailure(probe);
    cb.recordSuccess(probe);
    expect(cb.failureRate()).toBe(0);
    expect(cb.getState()).toBe('closed');
    // and it still works normally afterwards
    for (let i = 0; i < 4; i++) cb.recordFailure(cb.tryAcquire());
    expect(cb.getState()).toBe('open');
  });

  it('refused permits are inert', () => {
    const { cb, trip } = make();
    trip();
    const refused = cb.tryAcquire();
    expect(refused.allowed).toBe(false);
    cb.recordSuccess(refused);
    cb.recordFailure(refused);
    expect(cb.getState()).toBe('open');
  });

  it('survives many consecutive open/half-open/closed cycles with stale permits arriving from every earlier cycle', () => {
    const { cb, trip, advance, log } = make({ halfOpenSuccessThreshold: 1 });
    const stale: Array<ReturnType<typeof cb.tryAcquire>> = [];
    for (let cycle = 0; cycle < 5; cycle++) {
      stale.push(cb.tryAcquire()); // a closed-state call that will outlive this cycle
      trip();
      expect(cb.getState()).toBe('open');
      advance(1000);
      expect(cb.getState()).toBe('half_open');
      stale.push(cb.tryAcquire()); // a probe that will outlive this cycle: use a slot, then fail a second probe to re-open
      cb.recordFailure(cb.tryAcquire());
      expect(cb.getState()).toBe('open');
      advance(1000);
      const probe = cb.tryAcquire();
      cb.recordSuccess(probe);
      expect(cb.getState()).toBe('closed');
      // everything stale arrives now, in both flavours; none of it may change the state or the window
      for (const p of stale) {
        cb.recordFailure(p);
        cb.recordSuccess(p);
      }
      expect(cb.getState()).toBe('closed');
      expect(cb.failureRate()).toBe(0);
    }
    expect(log.filter((l) => l === 'closed>open')).toHaveLength(5);
    expect(log.filter((l) => l === 'half_open>closed')).toHaveLength(5);
  });

  it('closing resets the window in O(1) without leaking old slot contents into later decisions', () => {
    // fill the ring with failures, close via probes, then check that old failures are not "remembered"
    const { cb, trip, advance } = make({ windowSize: 6, minimumCalls: 6, failureRateThreshold: 0.5, halfOpenSuccessThreshold: 1 });
    for (let i = 0; i < 6; i++) cb.recordFailure(cb.tryAcquire()); // ring full of failures -> open
    expect(cb.getState()).toBe('open');
    void trip;
    advance(1000);
    cb.recordSuccess(cb.tryAcquire()); // closed, window reset
    for (let i = 0; i < 6; i++) cb.recordSuccess(cb.tryAcquire()); // overwrite the whole ring with successes
    expect(cb.failureRate()).toBe(0);
    for (let i = 0; i < 2; i++) cb.recordFailure(cb.tryAcquire());
    expect(cb.failureRate()).toBeCloseTo(2 / 6, 10);
    expect(cb.getState()).toBe('closed');
  });
});

