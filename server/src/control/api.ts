import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { TokenBucket } from '../resilience/tokenBucket.js';
import { LruCache } from '../resilience/lru.js';
import { METRIC_DEFINITIONS, SCENARIOS, scaleScenario } from '../shared/scenarios.js';
import { SERVICE_EDGES, type AppConfig, type StreamEvent, type TopologyResponse } from '../shared/types.js';
import type { AppSettings } from './config.js';
import type { Orchestrator } from './orchestrator.js';
import { toCsv } from './report.js';
import { summarize } from './store.js';

const VERSION = '1.0.0';

/** Per-client token-bucket limiter for state-changing endpoints (public abuse protection). */
class ClientLimiter {
  private readonly buckets = new LruCache<string, TokenBucket>(500);
  constructor(private readonly perMinute: number) {}
  allow(client: string): boolean {
    let b = this.buckets.get(client);
    if (!b) {
      b = new TokenBucket({ capacity: this.perMinute, refillPerSec: this.perMinute / 60 });
      this.buckets.set(client, b);
    }
    return b.tryRemove(1);
  }
}

export function createApp(settings: AppSettings, orch: Orchestrator): { app: Express; closeStreams: () => void } {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', settings.trustProxy ? 1 : false);
  const mgr = orch.manager;
  const limiter = new ClientLimiter(settings.profile.startsPerMinute);

  app.use((_req, res, next) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-frame-options', 'DENY');
    next();
  });

  // ---- internal registration (services -> control plane), token protected, loopback/private use only
  app.post('/internal/register', express.json({ limit: '4kb' }), (req, res) => {
    if (!mgr.acceptsToken(req.header('x-lab-token'))) return void res.status(401).json({ error: 'unauthorized' });
    const { name, url, pid, startedAt } = req.body ?? {};
    if (!['gateway', 'catalog', 'order', 'payment'].includes(name) || typeof url !== 'string' || !/^http:\/\/[\w.-]+:\d+$/.test(url)) {
      return void res.status(400).json({ error: 'invalid registration' });
    }
    mgr.register({ name, url, pid: Number(pid) || 0, startedAt: Number(startedAt) || Date.now() });
    res.json({ ok: true });
  });

  // ---- health for the platform (Render health check path)
  app.get(['/healthz', '/api/health'], (_req, res) => {
    res.json({ status: 'ok', version: VERSION, profile: settings.profile.name, deployment: settings.mode, uptimeSec: Math.round(process.uptime()), rssMb: Math.round(orch.totalRssMb()) });
  });

  const api = express.Router();
  // CSRF defence: a browser always sends Origin on cross-site POSTs. Reject state-changing requests from another origin.
  api.use((req, res, next) => {
    const origin = req.header('origin');
    if (req.method !== 'GET' && req.method !== 'HEAD' && origin) {
      let ok = false;
      try {
        ok = new URL(origin).host === req.header('host');
      } catch {
        ok = false;
      }
      if (!ok) return void res.status(403).json({ error: 'cross-origin request rejected' });
    }
    next();
  });
  api.use(express.json({ limit: '32kb' }));

  api.get('/config', (_req, res) => {
    const cfg: AppConfig = {
      profile: settings.profile,
      deployment: settings.mode,
      version: VERSION,
      scenarios: SCENARIOS.map((s) => scaleScenario(s, settings.profile.loadScale)),
      metricDefinitions: METRIC_DEFINITIONS,
    };
    res.json(cfg);
  });

  api.get('/topology', (_req, res) => {
    const t: TopologyResponse = { services: mgr.health(), edges: [...SERVICE_EDGES], deployment: settings.mode };
    res.json(t);
  });

  api.get('/state', (_req, res) => {
    const active = orch.activeId ? orch.store.get(orch.activeId) : null;
    res.json({ services: mgr.health(), active: active ? summarize(active) : null, rssMb: Math.round(orch.totalRssMb()) });
  });

  api.get('/experiments', (_req, res) => res.json(orch.store.list().map(summarize)));

  api.get('/experiments/:id', (req, res) => {
    const e = orch.store.get(String(req.params.id));
    if (!e) return void res.status(404).json({ error: 'experiment not found' });
    res.json(e);
  });

  api.get('/experiments/:id/report.json', (req, res) => {
    const e = orch.store.get(String(req.params.id));
    if (!e) return void res.status(404).json({ error: 'experiment not found' });
    res.setHeader('content-disposition', `attachment; filename="resiliencelab-${e.id}.json"`);
    res.json(e);
  });

  api.get('/experiments/:id/report.csv', (req, res) => {
    const e = orch.store.get(String(req.params.id));
    if (!e) return void res.status(404).json({ error: 'experiment not found' });
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="resiliencelab-${e.id}.csv"`);
    res.send(toCsv(e));
  });

  api.post('/experiments', (req: Request, res: Response) => {
    if (!limiter.allow(req.ip ?? 'unknown')) return void res.status(429).json({ error: `rate limit: at most ${settings.profile.startsPerMinute} experiment starts per minute per client` });
    const r = orch.start(req.body);
    if (!r.ok) return void res.status(r.status).json({ error: r.errors[0] ?? 'invalid request', details: r.errors });
    res.status(202).json({ id: r.id });
  });

  api.post('/experiments/:id/cancel', (req, res) => {
    if (!limiter.allow(req.ip ?? 'unknown')) return void res.status(429).json({ error: 'rate limited' });
    const ok = orch.cancel(String(req.params.id));
    if (!ok) return void res.status(409).json({ error: 'that experiment is not running' });
    res.status(202).json({ ok: true });
  });

  api.post('/reset', async (_req, res) => {
    if (!limiter.allow(_req.ip ?? 'unknown')) return void res.status(429).json({ error: 'rate limited' });
    try {
      await orch.resetAll();
      res.json({ ok: true, services: mgr.health() });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });

  api.post('/services/:name/restart', async (req, res) => {
    const name = String(req.params.name);
    if (!['gateway', 'catalog', 'order', 'payment'].includes(name)) return void res.status(404).json({ error: 'unknown service' });
    if (orch.activeId) return void res.status(409).json({ error: 'cannot restart services while an experiment is running' });
    if (!limiter.allow(req.ip ?? 'unknown')) return void res.status(429).json({ error: 'rate limited' });
    try {
      await mgr.restart(name as 'gateway');
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });

  // ---- Server-Sent Events: progress, ticks, timeline events, health changes
  const clients = new Set<Response>();
  const perIp = new Map<string, number>();
  const MAX_SSE_PER_IP = 6;
  const MAX_SSE_BUFFER = 256 * 1024; // drop clients that stop reading instead of buffering for them
  api.get('/stream', (req, res) => {
    if (clients.size >= settings.profile.maxSseClients) return void res.status(503).json({ error: 'too many stream clients' });
    const ip = req.ip ?? 'unknown';
    if ((perIp.get(ip) ?? 0) >= MAX_SSE_PER_IP) return void res.status(429).json({ error: 'too many stream connections from this client' });
    perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const send = (e: StreamEvent) => {
      if (res.writableLength > MAX_SSE_BUFFER) {
        res.destroy();
        return;
      }
      res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    };
    send({ type: 'hello', serverTime: Date.now() });
    send({ type: 'health', data: mgr.health() });
    clients.add(res);
    const unsub = orch.subscribe(send);
    const hb = setInterval(() => res.write(': keep-alive\n\n'), 15000);
    const healthTimer = setInterval(() => send({ type: 'health', data: mgr.health() }), 1000);
    req.on('close', () => {
      perIp.set(ip, Math.max(0, (perIp.get(ip) ?? 1) - 1));
      clearInterval(hb);
      clearInterval(healthTimer);
      unsub();
      clients.delete(res);
    });
  });

  app.use('/api', api);
  app.use('/api', (_req, res) => res.status(404).json({ error: 'not found' }));

  // ---- static frontend (production)
  if (settings.staticDir && fs.existsSync(path.join(settings.staticDir, 'index.html'))) {
    const dir = settings.staticDir;
    app.use(express.static(dir, { index: 'index.html', maxAge: '1h', setHeaders: (res, p) => p.endsWith('index.html') && res.setHeader('cache-control', 'no-cache') }));
    app.get('*', (_req, res) => res.sendFile(path.join(dir, 'index.html')));
  }

  // JSON error handler (malformed JSON bodies etc.)
  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
    res.status(status).json({ error: status === 500 ? 'internal error' : err.type === 'entity.parse.failed' ? 'malformed JSON body' : err.message });
  });

  return {
    app,
    closeStreams: () => {
      for (const c of clients) c.end();
      clients.clear();
    },
  };
}
