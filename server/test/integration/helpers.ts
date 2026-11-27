import { ProcessServiceManager } from '../../src/control/serviceManager.js';
import type { ServiceName } from '../../src/shared/types.js';

export const TOKEN = 'test-token';

export async function startServices(): Promise<ProcessServiceManager> {
  const m = new ProcessServiceManager({ token: TOKEN, controlUrl: '', childHeapMb: 96, poolScale: 1 });
  await m.start();
  return m;
}

export async function reset(m: ProcessServiceManager, resilience?: unknown, seed = 1): Promise<void> {
  await Promise.all(
    (['catalog', 'payment', 'order', 'gateway'] as ServiceName[]).map((n) =>
      m.admin(n, 'POST', '/reset', { seed, ...(resilience && (n === 'gateway' || n === 'order') ? { resilience } : {}) }),
    ),
  );
}

export async function state(m: ProcessServiceManager, n: ServiceName) {
  return m.admin<{ counters: Record<string, any>; breakers: Record<string, string>; fault: Record<string, number>; pid: number; faultActive: boolean }>(n, 'GET', '/state');
}

export async function http(url: string, init: RequestInit = {}) {
  const t0 = performance.now();
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  const text = await r.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: r.status, headers: r.headers, body, ms: performance.now() - t0 };
}

export const order = (gw: string, key: string, itemId = 1) =>
  http(`${gw}/api/orders`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify({ itemId, qty: 2 }) });
