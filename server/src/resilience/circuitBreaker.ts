import { systemClock, type Clock } from './clock.js';
import type { BreakerConfig, BreakerState } from '../shared/types.js';

export interface BreakerListener {
  (from: BreakerState, to: BreakerState, reason: string): void;
}

/**
 * Permission to make one call. `generation` identifies the breaker generation in which it was issued:
 * the generation advances on EVERY state transition and on reset(), so an outcome that arrives after the
 * breaker has moved on (a slow probe from an earlier half-open cycle, a closed-state call that outlived a
 * whole open/recovery cycle) is recognised as stale and ignored instead of corrupting the current state.
 */
export type Permit = { allowed: true; probe: boolean; generation: number } | { allowed: false };

/**
 * Circuit breaker with a count-based sliding window.
 *
 *  closed    -> calls flow; outcomes recorded in a ring buffer of the last `windowSize` calls.
 *               When >= minimumCalls recorded and failureRate >= threshold -> open.
 *  open      -> calls rejected immediately until `openMs` has elapsed, then -> half_open.
 *  half_open -> at most `halfOpenMaxCalls` concurrent probe calls are admitted.
 *               `halfOpenSuccessThreshold` consecutive probe successes -> closed (window reset);
 *               any probe failure -> open again (timer restarts).
 *
 * Generations: every transition (and reset) starts a new generation; permits carry the generation they were
 * issued in and recordSuccess/recordFailure ignore permits from any other generation.
 *
 * Complexity: tryAcquire, recordSuccess, recordFailure, getState, failureRate and every state transition
 * (including closing, which only resets counters; the ring is never re-initialised) are O(1) time.
 * Memory is O(windowSize), allocated once in the constructor.
 */
export class CircuitBreaker {
  private state: BreakerState = 'closed';
  private readonly ring: boolean[]; // true = failure; only slots written since the last window reset are ever read
  private ringPos = 0;
  private ringCount = 0;
  private failures = 0;
  private openedAt = 0;
  private probesInFlight = 0;
  private probeSuccesses = 0;
  private gen = 0;
  private readonly clock: Clock;
  private listener: BreakerListener | null = null;

  constructor(
    private readonly cfg: BreakerConfig,
    clock: Clock = systemClock,
  ) {
    if (cfg.windowSize < 1) throw new RangeError('windowSize must be >= 1');
    if (cfg.minimumCalls < 1 || cfg.minimumCalls > cfg.windowSize) throw new RangeError('minimumCalls must be in [1, windowSize]');
    if (!(cfg.failureRateThreshold > 0 && cfg.failureRateThreshold <= 1)) throw new RangeError('failureRateThreshold must be in (0,1]');
    this.ring = new Array<boolean>(cfg.windowSize).fill(false);
    this.clock = clock;
  }

  onTransition(l: BreakerListener): void {
    this.listener = l;
  }

  /** Current state. Applies the open -> half_open timer lazily. */
  getState(): BreakerState {
    this.maybeHalfOpen();
    return this.state;
  }

  /** Current generation (advances on every transition and reset). Exposed for diagnostics and tests. */
  get generation(): number {
    return this.gen;
  }

  failureRate(): number {
    return this.ringCount === 0 ? 0 : this.failures / this.ringCount;
  }

  /** Ask for permission to make a call. Must be followed by recordSuccess/recordFailure if allowed. */
  tryAcquire(): Permit {
    this.maybeHalfOpen();
    if (this.state === 'closed') return { allowed: true, probe: false, generation: this.gen };
    if (this.state === 'open') return { allowed: false };
    // half_open
    if (this.probesInFlight >= this.cfg.halfOpenMaxCalls) return { allowed: false };
    this.probesInFlight++;
    return { allowed: true, probe: true, generation: this.gen };
  }

  recordSuccess(permit: Permit): void {
    if (!permit.allowed || permit.generation !== this.gen) return; // refused, or issued in an earlier generation
    if (permit.probe) {
      this.probesInFlight = Math.max(0, this.probesInFlight - 1);
      this.probeSuccesses++;
      if (this.probeSuccesses >= this.cfg.halfOpenSuccessThreshold) this.transition('closed', `${this.probeSuccesses} probe(s) succeeded`);
      return;
    }
    this.push(false);
  }

  recordFailure(permit: Permit): void {
    if (!permit.allowed || permit.generation !== this.gen) return;
    if (permit.probe) {
      this.probesInFlight = Math.max(0, this.probesInFlight - 1);
      this.transition('open', 'probe failed');
      return;
    }
    this.push(true);
    if (this.ringCount >= this.cfg.minimumCalls && this.failureRate() >= this.cfg.failureRateThreshold) {
      this.transition('open', `failure rate ${(this.failureRate() * 100).toFixed(0)}% over last ${this.ringCount} calls`);
    }
  }

  /** Return to closed with an empty window and a new generation: every outstanding permit becomes stale. No listener call. */
  reset(): void {
    this.state = 'closed';
    this.gen++;
    this.clearWindow();
    this.probesInFlight = 0;
    this.probeSuccesses = 0;
  }

  private push(failure: boolean): void {
    if (this.ringCount === this.cfg.windowSize) {
      if (this.ring[this.ringPos]) this.failures--;
    } else {
      this.ringCount++;
    }
    this.ring[this.ringPos] = failure;
    if (failure) this.failures++;
    this.ringPos = (this.ringPos + 1) % this.cfg.windowSize;
  }

  /**
   * O(1) window reset. Stale slot contents are never read: a slot is only inspected (in push) when the window
   * is full, and a full window means every slot has been rewritten since the last reset.
   */
  private clearWindow(): void {
    this.ringPos = 0;
    this.ringCount = 0;
    this.failures = 0;
  }

  private maybeHalfOpen(): void {
    if (this.state === 'open' && this.clock() - this.openedAt >= this.cfg.openMs) {
      this.transition('half_open', `open for ${this.cfg.openMs} ms`);
    }
  }

  private transition(to: BreakerState, reason: string): void {
    const from = this.state;
    if (from === to) return;
    this.state = to;
    this.gen++; // invalidates every permit issued before this transition
    this.probesInFlight = 0;
    this.probeSuccesses = 0;
    if (to === 'open') this.openedAt = this.clock();
    else if (to === 'closed') this.clearWindow();
    this.listener?.(from, to, reason);
  }
}
