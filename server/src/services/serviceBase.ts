import { timingSafeEqual } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import { z } from 'zod';
import { FaultEngine } from '../faults/faultEngine.js';
import { WorkPool } from '../resilience/bulkhead.js';
import { sleep } from '../resilience/clock.js';
import type { BreakerState, FaultConfig, PoolConfig, ServiceCounters, ServiceName } from '../shared/types.js';

export type Handler = (req: Request, res: Response) => Promise<void> | void;

export interface BreakerLogEntry {
  seq: number;
  ts: number;
  target: string;
  from: BreakerState;
  to: BreakerState;
  reason: string;
}

const faultSchema = z
  .object({
    latencyMs: z.number().min(0).max(30000),
    latencyJitterMs: z.number().min(0).max(10000),
    errorRate: z.number().min(0).max(1),
    errorStatus: z.number().int().min(400).max(599),
    timeoutRate: z.number().min(0).max(1),
    hangMs: z.number().min(100).max(60000),
    errorAfterWork: z.boolean(),
  })
  .partial()
  .strict();

const poolSchema = z.object({
  concurrency: z.number().int().min(1).max(256),
  queueLimit: z.number().int().min(0).max(5000),
  serviceTimeMs: z.number().min(0).max(1000),
});

const resetSchema = z.object({ seed: z.number().int().min(0).max(2 ** 32 - 1).default(1), pool: poolSchema.optional(), resilience: z.unknown().optional() });

/**
 * Shared skeleton for every bundled HTTP service:
 *  - finite capacity model (WorkPool) held for the whole request,
 *  - fault injection middleware (latency, errors, hangs),
 *  - authenticated admin API (reset, fault, state, events, crash),
 *  - /health (shallow, deliberately NOT affected by injected faults).
 * The admin API is the only way faults are controlled: there is no input that can name a URL or a command.
 */
export abstract class ServiceBase {
  readonly app: Express = express();
  readonly fault = new FaultEngine();
  readonly pool: WorkPool;
  readonly startedAt = Date.now();
  protected serviceTimeMs: number;
  protected c = { received: 0, s2xx: 0, s4xx: 0, s5xx: 0 };
  private breakerLog: BreakerLogEntry[] = [];
  private breakerSeq = 0;
  private lastPoolCfg: PoolConfig;

  constructor(
    readonly name: ServiceName,
    pool: PoolConfig,
    private readonly token: string,
    private readonly onCrash: (downMs: number) => void = (downMs) => defaultCrash(downMs),
  ) {
    this.pool = new WorkPool(pool.concurrency, pool.queueLimit);
    this.serviceTimeMs = pool.serviceTimeMs;
    this.lastPoolCfg = pool;
    this.app.disable('x-powered-by');
    this.app.get('/health', (_req, res) => {
      res.json({ status: 'ok', name: this.name, pid: process.pid, startedAt: this.startedAt, uptimeSec: Math.round((Date.now() - this.startedAt) / 1000) });
    });
    this.mountAdmin();
  }

  /** Register a business route wrapped with capacity, fault injection and counters. */
  protected route(method: 'get' | 'post', path: string, handler: Handler): void {
    this.app[method](path, express.json({ limit: '16kb' }), (req, res) => void this.serve(req, res, handler));
  }

  /** Hook run before capacity admission (the gateway rate limiter lives here). Return true if the response was sent. */
  protected preAdmission(_req: Request, _res: Response): boolean {
    return false;
  }

  private async serve(req: Request, res: Response, handler: Handler): Promise<void> {
    this.c.received++;
    res.on('finish', () => {
      if (res.statusCode >= 500) this.c.s5xx++;
      else if (res.statusCode >= 400) this.c.s4xx++;
      else this.c.s2xx++;
    });
    if (this.preAdmission(req, res)) return;
    const release = await this.pool.acquire();
    if (!release) {
      res.status(503).json({ error: 'overloaded', service: this.name });
      return;
    }
    try {
      const d = this.fault.decide();
      if (d.latencyMs > 0) await sleep(d.latencyMs);
      if (d.action === 'hang') {
        await this.fault.hang((cb) => res.on('close', cb));
        if (!res.writableEnded && !res.destroyed) res.status(503).json({ error: 'injected hang released', service: this.name });
        return;
      }
      if (d.action === 'error') {
        if (this.fault.config.errorAfterWork && this.serviceTimeMs > 0) await sleep(this.serviceTimeMs);
        res.status(d.status).json({ error: 'injected fault', service: this.name });
        return;
      }
      if (this.serviceTimeMs > 0) await sleep(this.serviceTimeMs);
      await handler(req, res);
    } catch (e) {
      if (!res.headersSent) res.status(500).json({ error: 'internal error', service: this.name, detail: (e as Error).message });
    } finally {
      release();
    }
  }

  // ------------------------------------------------------------ hooks for subclasses
  protected resetState(_seed: number): void {}
  protected applyResilience(_cfg: unknown): void {}
  protected extraCounters(): Partial<ServiceCounters> {
    return {};
  }
  protected breakerStates(): Record<string, BreakerState> {
    return {};
  }
  protected recordBreaker(target: string, from: BreakerState, to: BreakerState, reason: string): void {
    this.breakerLog.push({ seq: ++this.breakerSeq, ts: Date.now(), target, from, to, reason });
    if (this.breakerLog.length > 500) this.breakerLog.splice(0, this.breakerLog.length - 500);
  }

  // ------------------------------------------------------------ admin API
  private authorized(req: Request): boolean {
    const given = Buffer.from(String(req.header('x-lab-token') ?? ''));
    const expected = Buffer.from(this.token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private mountAdmin(): void {
    const admin = express.Router();
    admin.use(express.json({ limit: '16kb' }));
    admin.use((req, res, next) => {
      if (!this.authorized(req)) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      next();
    });
    admin.post('/reset', (req, res) => {
      const parsed = resetSchema.safeParse(req.body ?? {});
      if (!parsed.success) return void res.status(400).json({ error: 'invalid reset body', details: parsed.error.issues.map((i) => i.message) });
      const { seed, pool, resilience } = parsed.data;
      this.fault.clear();
      this.fault.resetCounters();
      this.fault.seed(seed);
      if (pool) {
        this.pool.concurrency = pool.concurrency;
        this.pool.queueLimit = pool.queueLimit;
        this.serviceTimeMs = pool.serviceTimeMs;
        this.lastPoolCfg = pool;
      }
      this.pool.resetStats();
      this.c = { received: 0, s2xx: 0, s4xx: 0, s5xx: 0 };
      this.breakerLog = [];
      this.resetState(seed);
      if (resilience !== undefined) this.applyResilience(resilience);
      res.json({ ok: true });
    });
    admin.post('/fault', (req, res) => {
      const parsed = faultSchema.safeParse(req.body ?? {});
      if (!parsed.success) return void res.status(400).json({ error: 'invalid fault config', details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
      this.fault.apply(parsed.data as Partial<FaultConfig>);
      res.json({ ok: true, fault: this.fault.config });
    });
    admin.delete('/fault', (_req, res) => {
      this.fault.clear();
      res.json({ ok: true, fault: this.fault.config });
    });
    admin.get('/state', (_req, res) => {
      res.json({
        name: this.name,
        pid: process.pid,
        startedAt: this.startedAt,
        fault: this.fault.config,
        faultActive: this.fault.active,
        hung: this.fault.hungCount,
        pool: { ...this.lastPoolCfg, concurrency: this.pool.concurrency, queueLimit: this.pool.queueLimit, inFlight: this.pool.inFlight, queued: this.pool.queued },
        counters: this.counters(),
        breakers: this.breakerStates(),
        lastBreakerSeq: this.breakerSeq,
      });
    });
    admin.get('/events', (req, res) => {
      const since = Number(req.query.since ?? 0) || 0;
      res.json({ events: this.breakerLog.filter((e) => e.seq > since), lastSeq: this.breakerSeq });
    });
    admin.post('/crash', (req, res) => {
      const downMs = Math.min(30000, Math.max(0, Number(req.body?.downMs ?? 0) || 0));
      res.status(202).json({ ok: true, crashing: true, downMs });
      setTimeout(() => this.onCrash(downMs), 25);
    });
    this.app.use('/admin', admin);
  }

  counters(): ServiceCounters {
    return {
      ...this.c,
      faultErrors: this.fault.counters.errors,
      faultHangs: this.fault.counters.hangs,
      faultLatencyInjected: this.fault.counters.latencyInjected,
      overloadRejections: this.pool.overloadRejections,
      maxInFlight: this.pool.maxActive,
      maxQueueDepth: this.pool.maxQueued,
      ...this.extraCounters(),
    };
  }
}

/** Hard exit used by POST /admin/crash (container mode): a restart policy brings the process back. */
export function defaultCrash(downMs: number): void {
  const marker = process.env.CRASH_MARKER_FILE;
  if (marker && downMs > 0) {
    import('node:fs').then((fs) => {
      try {
        fs.writeFileSync(marker, String(Date.now() + downMs));
      } catch {
        /* best effort */
      }
      process.exit(137);
    });
    return;
  }
  process.exit(137);
}
