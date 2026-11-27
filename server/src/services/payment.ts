import type { Request, Response } from 'express';
import { LruCache } from '../resilience/lru.js';
import { ServiceBase } from './serviceBase.js';
import type { PoolConfig, ServiceCounters } from '../shared/types.js';

interface StoredCharge {
  status: number;
  body: unknown;
}

/**
 * Simulated payment processor. POST /charge is NOT naturally idempotent, so it requires an
 * Idempotency-Key header and stores the first result per key (bounded LRU). A replayed key returns
 * the stored result and never creates a second charge. This is what makes retrying it safe.
 */
export class PaymentService extends ServiceBase {
  private store = new LruCache<string, StoredCharge>(5000);
  private chargesCommitted = 0;
  private idempotentReplays = 0;
  private nextChargeId = 1;

  constructor(pool: PoolConfig, token: string, onCrash?: (downMs: number) => void) {
    super('payment', pool, token, onCrash);
    this.route('post', '/charge', (req: Request, res: Response) => {
      const key = req.header('idempotency-key');
      if (!key || key.length > 128) return void res.status(400).json({ error: 'Idempotency-Key header (<=128 chars) is required' });
      const amount = Number(req.body?.amountCents);
      if (!Number.isInteger(amount) || amount <= 0 || amount > 10_000_000) return void res.status(400).json({ error: 'amountCents must be a positive integer <= 10000000' });
      // check-and-commit with no await in between: two concurrent requests with one key cannot both commit
      const prior = this.store.get(key);
      if (prior) {
        this.idempotentReplays++;
        res.setHeader('x-idempotent-replay', 'true');
        return void res.status(prior.status).json(prior.body);
      }
      const body = { chargeId: `ch_${this.nextChargeId++}`, orderId: String(req.body?.orderId ?? ''), amountCents: amount, status: 'captured' };
      this.chargesCommitted++;
      this.store.set(key, { status: 201, body });
      res.status(201).json(body);
    });
  }

  protected override resetState(): void {
    this.store = new LruCache(5000);
    this.chargesCommitted = 0;
    this.idempotentReplays = 0;
    this.nextChargeId = 1;
  }

  protected override extraCounters(): Partial<ServiceCounters> {
    return { chargesCommitted: this.chargesCommitted, idempotentReplays: this.idempotentReplays };
  }
}
