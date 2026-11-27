/**
 * Entry point for one bundled HTTP service. Selected with the SERVICE env var.
 * Spawned as a child process by the control plane (process mode) or run as its own container (compose).
 * Reads only a fixed set of environment variables; nothing here accepts a user-provided command or URL.
 */
import fs from 'node:fs';
import type { Server } from 'node:http';
import { DEFAULT_POOLS } from '../shared/scenarios.js';
import { SERVICE_NAMES, type ServiceName } from '../shared/types.js';
import { CatalogService } from './catalog.js';
import { GatewayService } from './gateway.js';
import { OrderService } from './order.js';
import { PaymentService } from './payment.js';
import type { ServiceBase } from './serviceBase.js';

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`missing required environment variable ${name}`);
  return v;
}

async function registerWithControlPlane(name: ServiceName, url: string, token: string): Promise<void> {
  const control = process.env.CONTROL_URL;
  if (!control) return;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const r = await fetch(`${control}/internal/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-lab-token': token },
        body: JSON.stringify({ name, url, pid: process.pid, startedAt: Date.now() }),
        signal: AbortSignal.timeout(2000),
      });
      if (r.ok) return;
    } catch {
      /* control plane not ready yet */
    }
    await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
  }
  console.error(`[${name}] could not register with control plane`);
}

async function main(): Promise<void> {
  const name = env('SERVICE') as ServiceName;
  if (!SERVICE_NAMES.includes(name)) throw new Error(`unknown SERVICE ${name}`);
  const token = env('LAB_INTERNAL_TOKEN');
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(env('PORT'));
  const poolScale = Number(process.env.POOL_SCALE ?? '1');
  const pool = { ...DEFAULT_POOLS[name], concurrency: Math.max(1, Math.round(DEFAULT_POOLS[name].concurrency * poolScale)) };

  // Container mode: honour a crash marker so a restart policy cannot bring the service back before downMs elapsed.
  const marker = process.env.CRASH_MARKER_FILE;
  if (marker && fs.existsSync(marker)) {
    const until = Number(fs.readFileSync(marker, 'utf8')) || 0;
    fs.rmSync(marker, { force: true });
    const wait = until - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, 30000)));
  }

  let svc: ServiceBase;
  switch (name) {
    case 'catalog':
      svc = new CatalogService(pool, token);
      break;
    case 'payment':
      svc = new PaymentService(pool, token);
      break;
    case 'order':
      svc = new OrderService(pool, token, { catalogUrl: env('CATALOG_URL'), paymentUrl: env('PAYMENT_URL') });
      break;
    case 'gateway':
      svc = new GatewayService(pool, token, { catalogUrl: env('CATALOG_URL'), orderUrl: env('ORDER_URL') });
      break;
  }

  const server: Server = svc.app.listen(port, host, () => {
    const url = process.env.SERVICE_PUBLIC_URL ?? `http://${host}:${port}`;
    console.log(`[${name}] listening on ${host}:${port} pid=${process.pid}`);
    void registerWithControlPlane(name, url, token);
  });
  server.keepAliveTimeout = 30_000;

  // Process mode: exit if the control plane disappears (e.g. it was OOM-killed), so no orphan keeps the port.
  const parent = Number(process.env.PARENT_PID ?? 0);
  if (parent > 0) {
    setInterval(() => {
      try {
        process.kill(parent, 0);
      } catch {
        process.exit(0);
      }
    }, 2000).unref();
  }

  const shutdown = () => {
    svc.fault.releaseHung();
    server.close(() => process.exit(0));
    server.closeAllConnections();
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
