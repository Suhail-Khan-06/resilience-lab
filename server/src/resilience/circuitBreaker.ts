import { systemClock, type Clock } from './clock.js';
import type { BreakerConfig, BreakerState } from '../shared/types.js';

export interface BreakerListener {
  (from: BreakerState, to: BreakerState, reason: string): void;
}

export type Permit = { allowed: true; probe: boolean } | { allowed: false };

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
 * Every operation is O(1) time; memory is O(windowSize).
 */
export class CircuitBreaker {
  private state: BreakerState = 'closed';
  private readonly ring: boolean[]; // true = failure
  private ringPos = 0;
  private ringCount = 0;
  private failures = 0;
  private openedAt = 0;
  private probesInFlight = 0;
  private probeSuccesses = 0;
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

  failureRate(): number {
    return this.ringCount === 0 ? 0 : this.failures / this.ringCount;
  }

  /** Ask for permission to make a call. Must be followed by recordSuccess/recordFailure if allowed. */
  tryAcquire(): Permit {
    this.maybeHalfOpen();
    if (this.state === 'closed') return { allowed: true, probe: false };
    if (this.state === 'open') return { allowed: false };
    // half_open
    if (this.probesInFlight >= this.cfg.halfOpenMaxCalls) return { allowed: false };
    this.probesInFlight++;
    return { allowed: true, probe: true };
  }

  recordSuccess(permit: Permit): void {
    if (!permit.allowed) return;
    if (permit.probe) {
      if (this.state !== 'half_open') return; // stale probe from before a transition
      this.probesInFlight = Math.max(0, this.probesInFlight - 1);
      this.probeSuccesses++;
      if (this.probeSuccesses >= this.cfg.halfOpenSuccessThreshold) this.transition('closed', `${this.probeSuccesses} probe(s) succeeded`);
      return;
    }
    if (this.state === 'closed') this.push(false);
  }

  recordFailure(permit: Permit): void {
    if (!permit.allowed) return;
    if (permit.probe) {
      if (this.state !== 'half_open') return;
      this.probesInFlight = Math.max(0, this.probesInFlight - 1);
      this.transition('open', 'probe failed');
      return;
    }
    if (this.state !== 'closed') return;
    this.push(true);
    if (this.ringCount >= this.cfg.minimumCalls && this.failureRate() >= this.cfg.failureRateThreshold) {
      this.transition('open', `failure rate ${(this.failureRate() * 100).toFixed(0)}% over last ${this.ringCount} calls`);
    }
  }

  /** Release a probe permit without recording an outcome (e.g. the call was cancelled by the caller). */
  releaseProbe(permit: Permit): void {
    if (permit.allowed && permit.probe && this.state === 'half_open') this.probesInFlight = Math.max(0, this.probesInFlight - 1);
  }

  reset(): void {
    this.state = 'closed';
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

  private clearWindow(): void {
    this.ring.fill(false);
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
    if (to === 'open') {
      this.openedAt = this.clock();
      this.probesInFlight = 0;
      this.probeSuccesses = 0;
    } else if (to === 'half_open') {
      this.probesInFlight = 0;
      this.probeSuccesses = 0;
    } else if (to === 'closed') {
      this.clearWindow();
      this.probesInFlight = 0;
      this.probeSuccesses = 0;
    }
    this.listener?.(from, to, reason);
  }
}
