import type { Request, Response } from 'express';
import { mulberry32, deriveSeed } from '../resilience/rng.js';
import { LruCache } from '../resilience/lru.js';
import { ResilientClient, type CallResult } from '../resilience/resilientClient.js';
import { PASSTHROUGH_POLICY } from '../resilience/config.js';
import { ServiceBase } from './serviceBase.js';
import type { BreakerState, PoolConfig, ResilienceConfig, ServiceCounters } from '../shared/types.js';

interface StoredOrder {
  status: number;
  body: unknown;
  degraded: string | null;
}

export interface OrderDeps {
  catalogUrl: string;
  paymentUrl: string;
}

/** Send a downstream failure to our caller with the right status and rejection marker. */
export function sendFailure(res: Response, r: CallResult, what: string): void {
  if (r.kind === 'circuit_open') {
    res.setHeader('x-rejected-by', 'circuit_breaker');
    return void res.status(503).json({ error: `${what}: circuit open` });
  }
  if (r.kind === 'bulkhead_full') {
    res.setHeader('x-rejected-by', 'bulkhead');
    return void res.status(503).json({ error: `${what}: bulkhead full` });
  }
  if (r.kind === 'timeout') return void res.status(504).json({ error: `${what}: timeout` });
  if (r.kind === 'connect') return void res.status(502).json({ error: `${what}: connection failed` });
  if (r.kind === 'http_4xx') return void res.status(r.status).json(r.body ?? { error: what });
  return void res.status(502).json({ error: `${what}: upstream error ${r.status}` });
}

/**
 * Order service: validates an order, reads the price from catalog, charges payment, stores the
 * result under the caller's Idempotency-Key.
 *
 * Graceful degradation (when enabled by the resilience config):
 *  - catalog unavailable  -> use last known price from a bounded cache (marked x-degraded: stale-price)
 *  - payment unavailable  -> accept the order as pending_payment and answer 202 (x-degraded: payment-deferred)
 */
export class OrderService extends ServiceBase {
  private readonly catalog: ResilientClient;
  private readonly payment: ResilientClient;
  private cfg: Pick<ResilienceConfig, 'order'> | null = null;
  private orders = new LruCache<string, StoredOrder>(5000);
  private priceCache = new LruCache<number, number>(500);
  private ordersCreated = 0;
  private replays = 0;
  private deferred = 0;
  private staleServed = 0;
  private pending: string[] = []; // bounded ring of orders awaiting payment
  /** Requests currently being processed, by idempotency key: concurrent duplicates wait instead of racing. */
  private inFlightKeys = new Map<string, Promise<void>>();

  constructor(pool: PoolConfig, token: string, deps: OrderDeps, onCrash?: (downMs: number) => void) {
    super('order', pool, token, onCrash);
    const rng = mulberry32(deriveSeed(1, 'order'));
    const evt = (t: string, f: BreakerState, to: BreakerState, r: string) => this.recordBreaker(t, f, to, r);
    this.catalog = new ResilientClient('catalog', deps.catalogUrl, PASSTHROUGH_POLICY, { rng, onBreakerTransition: evt });
    this.payment = new ResilientClient('payment', deps.paymentUrl, PASSTHROUGH_POLICY, { rng, onBreakerTransition: evt });
    this.route('post', '/orders', (req, res) => this.createOrder(req, res));
  }

  private async createOrder(req: Request, res: Response): Promise<void> {
    const key = req.header('idempotency-key');
    if (!key || key.length > 128) return void res.status(400).json({ error: 'Idempotency-Key header (<=128 chars) is required' });
    const itemId = Number(req.body?.itemId);
    const qty = Number(req.body?.qty ?? 1);
    if (!Number.isInteger(itemId) || itemId < 1 || itemId > 100000) return void res.status(400).json({ error: 'itemId must be a positive integer' });
    if (!Number.isInteger(qty) || qty < 1 || qty > 10) return void res.status(400).json({ error: 'qty must be an integer in [1,10]' });

    const running = this.inFlightKeys.get(key);
    if (running) await running; // a concurrent duplicate waits for the first attempt, then replays its stored result
    const prior = this.orders.get(key);
    if (prior) {
      this.replays++;
      res.setHeader('x-idempotent-replay', 'true');
      if (prior.degraded) res.setHeader('x-degraded', prior.degraded);
      return void res.status(prior.status).json(prior.body);
    }

    let release!: () => void;
    this.inFlightKeys.set(key, new Promise<void>((r) => (release = r)));
    try {
      await this.processOrder(key, itemId, qty, res);
    } finally {
      this.inFlightKeys.delete(key);
      release();
    }
  }

  private async processOrder(key: string, itemId: number, qty: number, res: Response): Promise<void> {
    const fb = this.cfg?.order;
    let degraded: string | null = null;

    // 1. price lookup
    let price: number;
    const c = await this.catalog.call({ method: 'GET', path: `/items/${itemId}` });
    if (c.ok) {
      price = Number((c.body as { priceCents?: number })?.priceCents ?? 0);
      this.priceCache.set(itemId, price);
    } else {
      const cached = fb?.staleCatalogFallback && c.kind !== 'http_4xx' ? this.priceCache.get(itemId) : undefined;
      if (cached === undefined) return sendFailure(res, c, 'catalog');
      price = cached;
      degraded = 'stale-price';
      this.staleServed++;
    }

    // 2. payment (safe to retry: idempotency key is forwarded)
    const orderId = `ord_${key}`;
    const p = await this.payment.call({
      method: 'POST',
      path: '/charge',
      body: { orderId, amountCents: price * qty },
      idempotencyKey: `pay_${key}`,
    });
    let status: 'paid' | 'pending_payment' = 'paid';
    if (!p.ok) {
      if (fb?.deferPaymentFallback && p.kind !== 'http_4xx') {
        status = 'pending_payment';
        degraded = degraded ? `${degraded},payment-deferred` : 'payment-deferred';
        this.deferred++;
        this.pending.push(orderId);
        if (this.pending.length > 1000) this.pending.shift();
      } else {
        return sendFailure(res, p, 'payment');
      }
    }
    const body = { orderId, itemId, qty, totalCents: price * qty, status, degraded };
    const httpStatus = status === 'paid' ? 201 : 202;
    this.orders.set(key, { status: httpStatus, body, degraded });
    this.ordersCreated++;
    if (degraded) res.setHeader('x-degraded', degraded);
    res.status(httpStatus).json(body);
  }

  protected override resetState(seed: number): void {
    this.orders = new LruCache(5000);
    this.inFlightKeys.clear();
    this.priceCache = new LruCache(500);
    this.ordersCreated = this.replays = this.deferred = this.staleServed = 0;
    this.pending = [];
    this.catalog.resetCounters();
    this.payment.resetCounters();
    this.catalog.setRng(mulberry32(deriveSeed(seed, 'order.catalog')));
    this.payment.setRng(mulberry32(deriveSeed(seed, 'order.payment')));
  }

  protected override applyResilience(cfg: unknown): void {
    const c = cfg as ResilienceConfig;
    this.cfg = c;
    this.catalog.configure(c.order.catalog);
    this.payment.configure(c.order.payment);
  }

  protected override breakerStates(): Record<string, BreakerState> {
    const out: Record<string, BreakerState> = {};
    const a = this.catalog.breakerState();
    const b = this.payment.breakerState();
    if (a) out.catalog = a;
    if (b) out.payment = b;
    return out;
  }

  protected override extraCounters(): Partial<ServiceCounters> {
    return {
      ordersCreated: this.ordersCreated,
      orderReplays: this.replays,
      paymentDeferred: this.deferred,
      staleCacheServed: this.staleServed,
      downstream: { catalog: this.catalog.counters, payment: this.payment.counters },
    };
  }
}
