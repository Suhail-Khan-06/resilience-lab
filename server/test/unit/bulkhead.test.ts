import { describe, expect, it } from 'vitest';
import { Bulkhead, BulkheadRejectedError, WorkPool } from '../../src/resilience/bulkhead.js';
import { LruCache } from '../../src/resilience/lru.js';

describe('Bulkhead', () => {
  it('admits up to maxConcurrent and rejects the rest immediately when there is no queue', async () => {
    const b = new Bulkhead(3, 0);
    const releases = await Promise.all([b.acquire(), b.acquire(), b.acquire()]);
    expect(b.inFlight).toBe(3);
    await expect(b.acquire()).rejects.toBeInstanceOf(BulkheadRejectedError);
    expect(b.rejectedCount).toBe(1);
    releases[0]!();
    await expect(b.acquire()).resolves.toBeTypeOf('function');
  });

  it('never exceeds the limit under heavy contention', async () => {
    const b = new Bulkhead(4, 100, 5000);
    let running = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 60 }, async () => {
        const release = await b.acquire();
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        release();
      }),
    );
    expect(peak).toBeLessThanOrEqual(4);
    expect(b.peakInFlight).toBeLessThanOrEqual(4);
    expect(b.inFlight).toBe(0);
  });

  it('queues FIFO and hands slots over directly', async () => {
    const b = new Bulkhead(1, 2, 5000);
    const r1 = await b.acquire();
    const order: number[] = [];
    const p2 = b.acquire().then((r) => (order.push(2), r));
    const p3 = b.acquire().then((r) => (order.push(3), r));
    await expect(b.acquire()).rejects.toBeInstanceOf(BulkheadRejectedError); // queue full
    expect(b.queued).toBe(2);
    r1();
    (await p2)();
    (await p3)();
    expect(order).toEqual([2, 3]);
    expect(b.inFlight).toBe(0);
  });

  it('times out waiters', async () => {
    const b = new Bulkhead(1, 1, 30);
    const r1 = await b.acquire();
    await expect(b.acquire()).rejects.toMatchObject({ reason: 'queue_timeout' });
    r1();
    expect(b.queued).toBe(0);
  });

  it('release is idempotent', async () => {
    const b = new Bulkhead(1, 0);
    const r = await b.acquire();
    r();
    r();
    expect(b.inFlight).toBe(0);
    await b.acquire();
    await expect(b.acquire()).rejects.toBeInstanceOf(BulkheadRejectedError);
  });
});

describe('WorkPool (service capacity model)', () => {
  it('queues beyond concurrency and signals overload beyond queueLimit', async () => {
    const pool = new WorkPool(2, 1);
    const a = await pool.acquire();
    const b = await pool.acquire();
    const cPromise = pool.acquire(); // queued
    expect(pool.queued).toBe(1);
    expect(await pool.acquire()).toBeNull(); // overload
    expect(pool.overloadRejections).toBe(1);
    a!();
    const c = await cPromise;
    expect(c).toBeTypeOf('function');
    b!();
    c!();
    expect(pool.inFlight).toBe(0);
    expect(pool.maxActive).toBe(2);
    expect(pool.maxQueued).toBe(1);
  });
});

describe('LruCache', () => {
  it('evicts the least recently used entry', () => {
    const c = new LruCache<string, number>(2);
    c.set('a', 1);
    c.set('b', 2);
    c.get('a'); // a is now most recent
    c.set('c', 3);
    expect(c.has('b')).toBe(false);
    expect(c.get('a')).toBe(1);
    expect(c.size).toBe(2);
  });
});
