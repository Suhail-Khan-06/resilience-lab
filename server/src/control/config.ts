import { randomBytes } from 'node:crypto';
import { LOCAL_LIMITS, PUBLIC_LIMITS } from '../shared/scenarios.js';
import type { LimitProfile } from '../shared/types.js';

export interface AppSettings {
  port: number;
  host: string;
  profile: LimitProfile;
  mode: 'process' | 'remote';
  token: string;
  staticDir: string | null;
  remoteUrls: { gateway: string; catalog: string; order: string; payment: string } | null;
  childHeapMb: number;
}

/**
 * All configuration comes from a fixed list of environment variables. Nothing here is user-controllable at runtime.
 *   PORT                 HTTP port of the control plane (Render sets this)
 *   HOST                 bind address of the control plane (default 0.0.0.0)
 *   LAB_PROFILE          "public" (tight limits) or "local" (default)
 *   SERVICE_MODE         "process" (child processes, default) or "remote" (Docker Compose)
 *   LAB_INTERNAL_TOKEN   shared secret for the services' admin API (generated randomly if unset in process mode)
 */
export function loadSettings(env: NodeJS.ProcessEnv = process.env): AppSettings {
  const profile = env.LAB_PROFILE === 'public' ? PUBLIC_LIMITS : LOCAL_LIMITS;
  const mode = env.SERVICE_MODE === 'remote' ? 'remote' : 'process';
  let token = env.LAB_INTERNAL_TOKEN ?? '';
  if (!token) {
    if (mode === 'remote') throw new Error('LAB_INTERNAL_TOKEN is required in remote (Docker Compose) mode');
    token = randomBytes(24).toString('hex');
  }
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid PORT ${env.PORT}`);
  return {
    port,
    host: env.HOST ?? '0.0.0.0',
    profile,
    mode,
    token,
    staticDir: env.STATIC_DIR ?? null,
    childHeapMb: profile.name === 'public' ? 64 : 128,
    remoteUrls:
      mode === 'remote'
        ? {
            gateway: env.GATEWAY_URL ?? 'http://gateway:4100',
            catalog: env.CATALOG_URL ?? 'http://catalog:4101',
            order: env.ORDER_URL ?? 'http://order:4102',
            payment: env.PAYMENT_URL ?? 'http://payment:4103',
          }
        : null,
  };
}
