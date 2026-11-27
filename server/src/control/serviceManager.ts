import { spawn, type ChildProcess } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { SERVICE_NAMES, type BreakerState, type FaultConfig, type ServiceHealth, type ServiceName } from '../shared/types.js';
import { NO_FAULT } from '../shared/types.js';

export interface RegistryEntry {
  name: ServiceName;
  url: string;
  pid: number;
  startedAt: number;
  registeredAt: number;
}

export interface ServiceManagerEvents {
  health: [ServiceHealth];
  crashed: [ServiceName, string];
  restarted: [ServiceName];
}

/**
 * Common plumbing: explicit service registry (services POST /internal/register on boot), authenticated
 * admin calls, and a health monitor that probes GET /health and GET /admin/state for every service.
 */
export abstract class ServiceManager extends EventEmitter<ServiceManagerEvents> {
  abstract readonly mode: 'process' | 'remote';
  protected readonly registry = new Map<ServiceName, RegistryEntry>();
  protected readonly healthMap = new Map<ServiceName, ServiceHealth>();
  private monitor: NodeJS.Timeout | null = null;
  private polling = false;
  private intervalMs = 1000;
  protected restarts = new Map<ServiceName, number>();

  constructor(protected readonly token: string) {
    super();
    for (const name of SERVICE_NAMES) {
      this.healthMap.set(name, {
        name,
        status: 'unknown',
        latencyMs: null,
        pid: null,
        url: null,
        startedAt: null,
        restarts: 0,
        fault: null,
        inFlight: null,
        queueDepth: null,
        breakers: {},
        lastChange: Date.now(),
      });
    }
  }

  abstract start(): Promise<void>;
  abstract stop(): Promise<void>;
  /** Resident memory of child processes owned by this manager (MB). 0 when not measurable (containers, non-Linux). */
  childrenRssMb(): number {
    return 0;
  }
  abstract url(name: ServiceName): string;
  /** Kill the service; it comes back after downMs. Resolves once the kill was issued. */
  abstract crash(name: ServiceName, downMs: number): Promise<void>;
  /** Bring a service (back) up and wait until it answers /health. */
  abstract ensureUp(name: ServiceName): Promise<void>;
  abstract restart(name: ServiceName): Promise<void>;

  register(entry: Omit<RegistryEntry, 'registeredAt'>): void {
    this.registry.set(entry.name, { ...entry, registeredAt: Date.now() });
  }
  registered(): RegistryEntry[] {
    return [...this.registry.values()];
  }
  acceptsToken(t: string | undefined): boolean {
    const given = Buffer.from(t ?? '');
    const expected = Buffer.from(this.token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  async ensureAllUp(): Promise<void> {
    await Promise.all(SERVICE_NAMES.map((n) => this.ensureUp(n)));
  }

  async admin<T = unknown>(name: ServiceName, method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, timeoutMs = 3000): Promise<T> {
    const r = await fetch(`${this.url(name)}/admin${path}`, {
      method,
      headers: { 'x-lab-token': this.token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw new Error(`admin ${method} ${name}${path} -> ${r.status} ${(await r.text()).slice(0, 200)}`);
    return (await r.json()) as T;
  }

  // ------------------------------------------------------------------ health monitoring
  startMonitor(intervalMs = 1000): void {
    this.setMonitorInterval(intervalMs);
  }
  setMonitorInterval(intervalMs: number): void {
    this.intervalMs = intervalMs;
    if (this.monitor) clearInterval(this.monitor);
    this.monitor = setInterval(() => void this.pollAll(), this.intervalMs);
    this.monitor.unref();
  }
  stopMonitor(): void {
    if (this.monitor) clearInterval(this.monitor);
    this.monitor = null;
  }

  health(): ServiceHealth[] {
    return SERVICE_NAMES.map((n) => ({ ...this.healthMap.get(n)!, restarts: this.restarts.get(n) ?? 0 }));
  }

  async pollAll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await Promise.all(SERVICE_NAMES.map((n) => this.pollOne(n)));
    } finally {
      this.polling = false;
    }
  }

  private async pollOne(name: ServiceName): Promise<void> {
    const prev = this.healthMap.get(name)!;
    let status: ServiceHealth['status'] = 'down';
    let latencyMs: number | null = null;
    const next: ServiceHealth = { ...prev };
    const t0 = performance.now();
    try {
      const r = await fetch(`${this.url(name)}/health`, { signal: AbortSignal.timeout(800) });
      latencyMs = performance.now() - t0;
      status = r.ok ? 'up' : 'down';
      await r.arrayBuffer();
    } catch {
      status = 'down';
    }
    next.status = status;
    next.latencyMs = latencyMs;
    next.url = this.url(name);
    const reg = this.registry.get(name);
    if (reg) {
      next.pid = reg.pid;
      next.startedAt = reg.startedAt;
    }
    if (status === 'up') {
      try {
        const s = await this.admin<{
          fault: FaultConfig;
          pid: number;
          startedAt: number;
          pool: { inFlight: number; queued: number };
          breakers: Record<string, BreakerState>;
        }>(name, 'GET', '/state', undefined, 800);
        next.fault = s.fault;
        next.pid = s.pid;
        next.startedAt = s.startedAt;
        next.inFlight = s.pool.inFlight;
        next.queueDepth = s.pool.queued;
        next.breakers = s.breakers;
      } catch {
        /* keep previous admin data */
      }
    } else {
      next.fault = null;
      next.inFlight = null;
      next.queueDepth = null;
      next.breakers = {};
    }
    if (prev.status !== status) next.lastChange = Date.now();
    this.healthMap.set(name, next);
    if (prev.status !== status && prev.status !== 'unknown') this.emit('health', { ...next });
  }

  protected async waitHealthy(name: ServiceName, timeoutMs = 15000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const r = await fetch(`${this.url(name)}/health`, { signal: AbortSignal.timeout(500) });
        if (r.ok) {
          await r.arrayBuffer();
          return;
        }
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error(`${name} did not become healthy within ${timeoutMs} ms`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** Clear every injected fault and wait for hung requests to be released. */
  async clearFaults(): Promise<void> {
    await Promise.all(
      SERVICE_NAMES.map(async (n) => {
        try {
          await this.admin(n, 'DELETE', '/fault');
        } catch {
          /* service down: nothing to clear; it will be reset when restarted */
        }
      }),
    );
  }
}

// =====================================================================================
// Process mode: services are child processes of the control plane
// =====================================================================================

interface Child {
  proc: ChildProcess | null;
  port: number;
  logs: string[];
  stopping: boolean;
  plannedDown: boolean;
  restartTimer: NodeJS.Timeout | null;
  consecutiveFailures: number;
}

export interface ProcessManagerOptions {
  token: string;
  /** Where children register themselves; empty string disables registration (CLI and tests). */
  controlUrl: string;
  /** Heap cap for each child (MB). */
  childHeapMb: number;
  /** Scales the simulated pool sizes in every child (public profile). */
  poolScale: number;
  host?: string;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export class ProcessServiceManager extends ServiceManager {
  readonly mode = 'process' as const;
  private readonly children = new Map<ServiceName, Child>();
  private readonly host: string;
  private started = false;

  constructor(private readonly opts: ProcessManagerOptions) {
    super(opts.token);
    this.host = opts.host ?? '127.0.0.1';
  }

  url(name: ServiceName): string {
    const c = this.children.get(name);
    if (!c) throw new Error(`service ${name} not allocated`);
    return `http://${this.host}:${c.port}`;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    for (const name of SERVICE_NAMES) {
      this.children.set(name, { proc: null, port: await getFreePort(), logs: [], stopping: false, plannedDown: false, restartTimer: null, consecutiveFailures: 0 });
    }
    // dependency order: leaves first
    for (const name of ['catalog', 'payment', 'order', 'gateway'] as ServiceName[]) {
      this.spawnService(name);
    }
    // generous: on a 0.1 CPU free instance four Node processes can take well over 15 s to boot
    await Promise.all(SERVICE_NAMES.map((n) => this.waitHealthy(n, 90_000)));
    this.startMonitor(1000);
    await this.pollAll();
  }

  private spawnService(name: ServiceName): void {
    const child = this.children.get(name)!;
    const isTs = import.meta.url.endsWith('.ts');
    const entry = fileURLToPath(new URL(`../services/runService.${isTs ? 'ts' : 'js'}`, import.meta.url));
    // small heap and semi-space: these services hold little state, and 5 processes must fit a 512 MB host
    const execArgv = [`--max-old-space-size=${this.opts.childHeapMb}`, '--max-semi-space-size=1', ...(isTs ? ['--import', 'tsx'] : [])];
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      NODE_ENV: process.env.NODE_ENV ?? 'production',
      SERVICE: name,
      PARENT_PID: String(process.pid),
      HOST: this.host,
      PORT: String(child.port),
      LAB_INTERNAL_TOKEN: this.opts.token,
      ...(this.opts.controlUrl ? { CONTROL_URL: this.opts.controlUrl } : {}),
      POOL_SCALE: String(this.opts.poolScale),
      CATALOG_URL: `http://${this.host}:${this.children.get('catalog')!.port}`,
      PAYMENT_URL: `http://${this.host}:${this.children.get('payment')!.port}`,
      ORDER_URL: `http://${this.host}:${this.children.get('order')!.port}`,
    };
    const proc = spawn(process.execPath, [...execArgv, entry], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.proc = proc;
    proc.on('error', (e) => {
      child.logs.push(`spawn error: ${e.message}`);
      if (child.proc === proc) child.proc = null;
    });
    const sink = (buf: Buffer) => {
      for (const line of buf.toString().split('\n')) {
        if (!line.trim()) continue;
        child.logs.push(line);
        if (child.logs.length > 200) child.logs.shift();
      }
    };
    proc.stdout?.on('data', sink);
    proc.stderr?.on('data', sink);
    proc.on('exit', (code, signal) => {
      if (child.proc === proc) child.proc = null;
      if (child.stopping) return;
      this.emit('crashed', name, `exited code=${code} signal=${signal}`);
      if (child.plannedDown) return; // crash(): its own timer restarts the service
      // unplanned exit: supervisor restarts with a small delay, giving up after repeated fast failures
      child.consecutiveFailures++;
      if (child.consecutiveFailures > 5) return;
      child.restartTimer = setTimeout(() => void this.bringUp(name).catch(() => undefined), 500 * child.consecutiveFailures);
    });
  }

  private async bringUp(name: ServiceName): Promise<void> {
    const child = this.children.get(name)!;
    if (child.proc || child.stopping) return;
    child.plannedDown = false;
    this.spawnService(name);
    await this.waitHealthy(name, 60_000);
    child.consecutiveFailures = 0;
    this.restarts.set(name, (this.restarts.get(name) ?? 0) + 1);
    this.emit('restarted', name);
  }

  async crash(name: ServiceName, downMs: number): Promise<void> {
    const child = this.children.get(name)!;
    if (child.restartTimer) clearTimeout(child.restartTimer);
    child.plannedDown = true;
    await this.killAndWait(name); // a real, uncatchable crash; wait for the exit so a short downMs cannot race it
    child.restartTimer = setTimeout(() => void this.bringUp(name).catch(() => undefined), Math.max(0, downMs));
  }

  async ensureUp(name: ServiceName): Promise<void> {
    const child = this.children.get(name)!;
    if (child.restartTimer) {
      clearTimeout(child.restartTimer);
      child.restartTimer = null;
    }
    if (!child.proc) await this.bringUp(name);
    else await this.waitHealthy(name);
  }

  async restart(name: ServiceName): Promise<void> {
    const child = this.children.get(name)!;
    if (child.restartTimer) clearTimeout(child.restartTimer);
    child.plannedDown = true;
    await this.killAndWait(name);
    await this.bringUp(name);
  }

  private killAndWait(name: ServiceName, signal: NodeJS.Signals = 'SIGKILL'): Promise<void> {
    const child = this.children.get(name)!;
    const proc = child.proc;
    if (!proc) return Promise.resolve();
    return new Promise((resolve) => {
      proc.once('exit', () => resolve());
      proc.kill(signal);
    });
  }

  /** Sum of VmRSS of the child processes, read from /proc (Linux). Returns 0 elsewhere. */
  override childrenRssMb(): number {
    let pages = 0;
    for (const c of this.children.values()) {
      const pid = c.proc?.pid;
      if (!pid) continue;
      try {
        pages += Number(fs.readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1] ?? 0);
      } catch {
        return 0; // no /proc on this platform
      }
    }
    return (pages * 4096) / 1048576;
  }

  logs(name: ServiceName): string[] {
    return [...(this.children.get(name)?.logs ?? [])];
  }

  /** Graceful shutdown: SIGTERM every child, then SIGKILL stragglers. */
  async stop(): Promise<void> {
    this.stopMonitor();
    const waits: Promise<void>[] = [];
    for (const [name, child] of this.children) {
      child.stopping = true;
      if (child.restartTimer) clearTimeout(child.restartTimer);
      const proc = child.proc;
      if (!proc) continue;
      waits.push(
        new Promise<void>((resolve) => {
          const force = setTimeout(() => proc.kill('SIGKILL'), 2500);
          proc.once('exit', () => {
            clearTimeout(force);
            resolve();
          });
          proc.kill('SIGTERM');
        }),
      );
      void name;
    }
    await Promise.all(waits);
    this.started = false;
  }
}

// =====================================================================================
// Remote mode (Docker Compose): services are separate containers reachable by URL
// =====================================================================================

export class RemoteServiceManager extends ServiceManager {
  readonly mode = 'remote' as const;

  constructor(
    token: string,
    private readonly urls: Record<ServiceName, string>,
  ) {
    super(token);
  }

  url(name: ServiceName): string {
    return this.urls[name];
  }

  async start(): Promise<void> {
    await Promise.all(SERVICE_NAMES.map((n) => this.waitHealthy(n, 60000)));
    this.startMonitor(1000);
    await this.pollAll();
  }

  async stop(): Promise<void> {
    this.stopMonitor();
  }

  /** Container mode: ask the service to exit; the Docker restart policy and crash marker bring it back after downMs. */
  async crash(name: ServiceName, downMs: number): Promise<void> {
    await this.admin(name, 'POST', '/crash', { downMs });
  }

  async ensureUp(name: ServiceName): Promise<void> {
    await this.waitHealthy(name, 60000);
  }

  async restart(name: ServiceName): Promise<void> {
    await this.crash(name, 0);
    await new Promise((r) => setTimeout(r, 500));
    await this.waitHealthy(name, 60000);
    this.restarts.set(name, (this.restarts.get(name) ?? 0) + 1);
    this.emit('restarted', name);
  }
}

export const EMPTY_FAULT = NO_FAULT;
