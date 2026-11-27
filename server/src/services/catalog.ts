import type { Request, Response } from 'express';
import { ServiceBase } from './serviceBase.js';
import type { PoolConfig } from '../shared/types.js';

export const CATALOG_SIZE = 200;

export interface CatalogItem {
  id: number;
  sku: string;
  name: string;
  priceCents: number;
  stock: number;
}

/** Deterministic in-memory product catalogue. Pure reads: every operation is idempotent. */
export function buildCatalog(): CatalogItem[] {
  return Array.from({ length: CATALOG_SIZE }, (_, i) => ({
    id: i + 1,
    sku: `SKU-${1000 + i}`,
    name: `Item ${i + 1}`,
    priceCents: 500 + ((i * 7919) % 9500),
    stock: 100,
  }));
}

export class CatalogService extends ServiceBase {
  private readonly items = buildCatalog();

  constructor(pool: PoolConfig, token: string, onCrash?: (downMs: number) => void) {
    super('catalog', pool, token, onCrash);
    this.route('get', '/items/:id', (req: Request, res: Response) => {
      const id = Number(req.params.id);
      const item = Number.isInteger(id) ? this.items[id - 1] : undefined;
      if (!item) return void res.status(404).json({ error: 'item not found' });
      res.json(item);
    });
    this.route('get', '/items', (req: Request, res: Response) => {
      const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 10) || 10));
      res.json({ items: this.items.slice(0, limit), total: this.items.length });
    });
  }
}
