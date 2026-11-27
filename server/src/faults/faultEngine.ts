import { mulberry32, type Rng } from '../resilience/rng.js';
import { NO_FAULT, type FaultConfig } from '../shared/types.js';

export interface FaultDecision {
  /** Latency to inject before doing any work (ms). */
  latencyMs: number;
  action: 'none' | 'error' | 'hang';
  status: number;
}

/**
 * Per-service fault injection engine. All randomness comes from a seeded PRNG so a given
 * (seed, request sequence) yields the same fault pattern.
 *
 * Fault types: added latency (with jitter), HTTP error injection, request "timeouts"
 * (accepted but never answered, until hangMs elapses, the client disconnects, or the fault is cleared).
 * Hung requests are tracked so clear()/reset() always releases them: no leaked timers or sockets.
 */
export class FaultEngine {
  private cfg: FaultConfig = { ...NO_FAULT };
  private rng: Rng = mulberry32(1);
  private readonly hung = new Set<() => void>();
  counters = { errors: 0, hangs: 0, latencyInjected: 0 };

  get config(): FaultConfig {
    return { ...this.cfg };
  }
  get active(): boolean {
    const c = this.cfg;
    return c.latencyMs > 0 || c.errorRate > 0 || c.timeoutRate > 0;
  }
  get hungCount(): number {
    return this.hung.size;
  }

  seed(seed: number): void {
    this.rng = mulberry32(seed);
  }

  apply(partial: Partial<FaultConfig>): void {
    this.cfg = { ...this.cfg, ...partial };
  }

  /** Remove all faults and release every hung request. */
  clear(): void {
    this.cfg = { ...NO_FAULT };
    this.releaseHung();
  }

  resetCounters(): void {
    this.counters = { errors: 0, hangs: 0, latencyInjected: 0 };
  }

  releaseHung(): void {
    for (const release of [...this.hung]) release();
    this.hung.clear();
  }

  decide(): FaultDecision {
    const c = this.cfg;
    let latency = 0;
    if (c.latencyMs > 0) {
      const jitter = c.latencyJitterMs > 0 ? (this.rng() * 2 - 1) * c.latencyJitterMs : 0;
      latency = Math.max(0, c.latencyMs + jitter);
      this.counters.latencyInjected++;
    }
    if (c.timeoutRate > 0 && this.rng() < c.timeoutRate) {
      this.counters.hangs++;
      return { latencyMs: latency, action: 'hang', status: 0 };
    }
    if (c.errorRate > 0 && this.rng() < c.errorRate) {
      this.counters.errors++;
      return { latencyMs: latency, action: 'error', status: c.errorStatus };
    }
    return { latencyMs: latency, action: 'none', status: 200 };
  }

  /**
   * Park a request without answering it. Resolves when released (fault cleared), when hangMs
   * elapses, or when `onClose` registration reports the client went away.
   */
  hang(registerClose: (cb: () => void) => void): Promise<void> {
    return new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      const release = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        this.hung.delete(release);
        resolve();
      };
      timer = setTimeout(release, this.cfg.hangMs);
      this.hung.add(release);
      registerClose(release);
    });
  }
}
