import type { Request, Response } from 'express';
import { LruCache } from '../resilience/lru.js';
import { mulberry32, deriveSeed } from '../resilience/rng.js';
import { TokenBucket } from '../resilience/tokenBucket.js';
import { ResilientClient } from '../resilience/resilientClient.js';
import { PASSTHROUGH_POLICY } from '../resilience/config.js';
import { sendFailure } from './order.js';
import { ServiceBase } from './serviceBase.js';
import type { BreakerState, PoolConfig, ResilienceConfig, ServiceCounters } from '../shared/types.js';

export interface GatewayDeps {
  catalogUrl: string;
  orderUrl: string;
}

/**
 * API gateway: the only entry point used by the workload generator.
 *   GET  /api/catalog/items/:id  -> catalog          (idempotent, retry-eligible, stale-cache fallback)
 *   POST /api/orders             -> order            (requires Idempotency-Key, so retry-eligible)
 * Ingress token bucket (optional) sheds excess load with 429 before a worker slot is consumed.
 * The shared WorkPool models a finite worker pool for ALL routes; per-route bulkheads prevent one slow
 * route from taking every slot.
 */
export class GatewayService extends ServiceBase {
  private readonly catalog: ResilientClient;
  private readonly order: ResilientClient;
  private limiter: TokenBucket | null = null;
  private cfg: ResilienceConfig | null = null;
  private cache = new LruCache<number, unknown>(500);
  private rateLimited = 0;
  private staleServed = 0;

  constructor(pool: PoolConfig, token: string, deps: GatewayDeps, onCrash?: (downMs: number) => void) {
    super('gateway', pool, token, onCrash);
    const rng = mulberry32(deriveSeed(1, 'gateway'));
    const evt = (t: string, f: BreakerState, to: BreakerState, r: string) => this.recordBreaker(t, f, to, r);
    this.catalog = new ResilientClient('catalog', deps.catalogUrl, PASSTHROUGH_POLICY, { rng, onBreakerTransition: evt });
    this.order = new ResilientClient('order', deps.orderUrl, PASSTHROUGH_POLICY, { rng, onBreakerTransition: evt });

    this.route('get', '/api/catalog/items/:id', (req, res) => this.getItem(req, res));
    this.route('post', '/api/orders', (req, res) => this.postOrder(req, res));
  }

  protected override preAdmission(_req: Request, res: Response): boolean {
    if (this.limiter && !this.limiter.tryRemove(1)) {
      this.rateLimited++;
      res.setHeader('x-rejected-by', 'rate_limiter');
      res.setHeader('retry-after', '1');
      res.status(429).json({ error: 'rate limited' });
      return true;
    }
    return false;
  }

  private async getItem(req: Request, res: Response): Promise<void> {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return void res.status(400).json({ error: 'invalid item id' });
    const r = await this.catalog.call({ method: 'GET', path: `/items/${id}` });
    res.setHeader('x-attempts', String(r.attempts));
    res.setHeader('x-retries', String(r.retries));
    if (r.ok) {
      this.cache.set(id, r.body);
      return void res.status(200).json(r.body);
    }
    if (this.cfg?.gateway.staleCacheFallback && r.kind !== 'http_4xx') {
      const stale = this.cache.get(id);
      if (stale !== undefined) {
        this.staleServed++;
        res.setHeader('x-degraded', 'stale-cache');
        return void res.status(200).json({ ...(stale as object), stale: true });
      }
    }
    sendFailure(res, r, 'catalog');
  }

  private async postOrder(req: Request, res: Response): Promise<void> {
    const key = req.header('idempotency-key');
    if (!key || key.length > 128) return void res.status(400).json({ error: 'Idempotency-Key header (<=128 chars) is required' });
    const r = await this.order.call({ method: 'POST', path: '/orders', body: req.body, idempotencyKey: key });
    res.setHeader('x-attempts', String(r.attempts));
    res.setHeader('x-retries', String(r.retries));
    if (r.ok) {
      const degraded = r.headers['x-degraded'];
      if (degraded) res.setHeader('x-degraded', degraded);
      if (r.headers['x-idempotent-replay']) res.setHeader('x-idempotent-replay', r.headers['x-idempotent-replay']);
      return void res.status(r.status).json(r.body);
    }
    sendFailure(res, r, 'order');
  }

  protected override resetState(seed: number): void {
    this.cache = new LruCache(500);
    this.rateLimited = 0;
    this.staleServed = 0;
    this.limiter = null;
    this.catalog.resetCounters();
    this.order.resetCounters();
    this.catalog.setRng(mulberry32(deriveSeed(seed, 'gateway.catalog')));
    this.order.setRng(mulberry32(deriveSeed(seed, 'gateway.order')));
  }

  protected override applyResilience(cfg: unknown): void {
    const c = cfg as ResilienceConfig;
    this.cfg = c;
    this.limiter = c.rateLimit ? new TokenBucket({ capacity: c.rateLimit.capacity, refillPerSec: c.rateLimit.refillPerSec }) : null;
    this.catalog.configure(c.gateway.catalog);
    this.order.configure(c.gateway.order);
  }

  protected override breakerStates(): Record<string, BreakerState> {
    const out: Record<string, BreakerState> = {};
    const a = this.catalog.breakerState();
    const b = this.order.breakerState();
    if (a) out.catalog = a;
    if (b) out.order = b;
    return out;
  }

  protected override extraCounters(): Partial<ServiceCounters> {
    return {
      rateLimited: this.rateLimited,
      staleCacheServed: this.staleServed,
      downstream: { catalog: this.catalog.counters, order: this.order.counters },
    };
  }
}
