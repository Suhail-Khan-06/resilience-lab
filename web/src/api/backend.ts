import { LOCAL_LIMITS, METRIC_DEFINITIONS, SCENARIOS } from '@shared/scenarios';
import { SERVICE_EDGES, SERVICE_NAMES } from '@shared/types';
import type {
  AppConfig,
  ExperimentRequest,
  ExperimentResult,
  ExperimentSummary,
  ServiceHealth,
  ServiceName,
  StreamEvent,
  TopologyResponse,
} from '@shared/types';
import { summarize } from '@server/control/store';
import { toCsv } from '@server/control/report';

export type Connection = 'connecting' | 'open' | 'lost' | 'static';

export interface Backend {
  readonly kind: 'live' | 'static';
  loadConfig(): Promise<AppConfig>;
  listExperiments(): Promise<ExperimentSummary[]>;
  getExperiment(id: string): Promise<ExperimentResult>;
  startExperiment(req: ExperimentRequest): Promise<{ id: string }>;
  cancel(id: string): Promise<void>;
  reset(): Promise<void>;
  restartService(name: ServiceName): Promise<void>;
  topology(): Promise<TopologyResponse>;
  /** Fetch/generate a downloadable report. */
  report(id: string, format: 'json' | 'csv'): Promise<{ filename: string; mime: string; content: string }>;
  subscribe(onEvent: (e: StreamEvent) => void, onConnection: (c: Connection) => void): () => void;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly details: string[] = [],
    readonly status = 0,
  ) {
    super(message);
  }
}

// Capability tokens returned by POST /api/experiments. Kept in localStorage (bounded) so the visitor who started an
// experiment can still cancel it after a reload or from a second tab. Never sent anywhere except the cancel request.
const TOKEN_KEY = 'resiliencelab.ownerTokens';
function loadTokens(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(TOKEN_KEY) ?? '{}') as Record<string, string>;
  } catch {
    return {};
  }
}
function saveToken(id: string, token: string): void {
  try {
    const all = loadTokens();
    all[id] = token;
    const keep = Object.entries(all).slice(-5); // at most the 5 most recent experiments
    localStorage.setItem(TOKEN_KEY, JSON.stringify(Object.fromEntries(keep)));
  } catch {
    /* storage unavailable: cancelling still works for the in-memory session via the map below */
  }
}
const memoryTokens = new Map<string, string>();

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) } });
  } catch {
    throw new ApiError('Cannot reach the ResilienceLab backend. Is it running?');
  }
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const b = (body ?? {}) as { error?: string; details?: string[] };
    throw new ApiError(b.error ?? `Request failed (${res.status})`, b.details ?? [], res.status);
  }
  return body as T;
}

// ----------------------------------------------------------------------------- live

export class LiveBackend implements Backend {
  readonly kind = 'live' as const;
  loadConfig = () => json<AppConfig>('/api/config');
  listExperiments = () => json<ExperimentSummary[]>('/api/experiments');
  getExperiment = (id: string) => json<ExperimentResult>(`/api/experiments/${encodeURIComponent(id)}`);
  startExperiment = async (req: ExperimentRequest) => {
    const r = await json<{ id: string; ownerToken?: string }>('/api/experiments', { method: 'POST', body: JSON.stringify(req) });
    if (r.ownerToken) {
      memoryTokens.set(r.id, r.ownerToken);
      saveToken(r.id, r.ownerToken);
    }
    return { id: r.id };
  };
  cancel = async (id: string) => {
    const token = memoryTokens.get(id) ?? loadTokens()[id];
    await json(`/api/experiments/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}', headers: token ? { 'x-experiment-token': token } : {} });
  };
  reset = async () => void (await json('/api/reset', { method: 'POST', body: '{}' }));
  restartService = async (name: ServiceName) => void (await json(`/api/services/${name}/restart`, { method: 'POST', body: '{}' }));
  topology = () => json<TopologyResponse>('/api/topology');
  async report(id: string, format: 'json' | 'csv') {
    const res = await fetch(`/api/experiments/${encodeURIComponent(id)}/report.${format}`);
    if (!res.ok) throw new ApiError(`Report download failed (${res.status})`);
    return { filename: `resiliencelab-${id}.${format}`, mime: format === 'csv' ? 'text/csv' : 'application/json', content: await res.text() };
  }

  subscribe(onEvent: (e: StreamEvent) => void, onConnection: (c: Connection) => void): () => void {
    let es: EventSource | null = null;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const types = ['hello', 'progress', 'tick', 'event', 'health', 'experiment_done'];
    const open = () => {
      onConnection('connecting');
      es = new EventSource('/api/stream');
      es.onopen = () => onConnection('open');
      es.onerror = () => {
        onConnection('lost');
        es?.close();
        if (!stopped) retry = setTimeout(open, 2000);
      };
      for (const t of types) {
        es.addEventListener(t, (m) => {
          try {
            onEvent(JSON.parse((m as MessageEvent).data) as StreamEvent);
          } catch {
            /* ignore malformed frame */
          }
        });
      }
    };
    open();
    return () => {
      stopped = true;
      if (retry) clearTimeout(retry);
      es?.close();
    };
  }
}

// ----------------------------------------------------------------------------- static (GitHub Pages)

interface RecordedIndex {
  generatedAt: string;
  environment?: ExperimentResult['environment'];
  scenarios: Array<{ id: string; scenarioId: string; file: string }>;
}

/**
 * Static fallback. There is NO backend: every number comes from experiments that were really run by
 * the benchmark CLI and committed to the repository. "Running" an experiment replays the recorded
 * timeline; nothing is simulated or generated.
 */
export class StaticBackend implements Backend {
  readonly kind = 'static' as const;
  private cache = new Map<string, ExperimentResult>();
  private index: RecordedIndex | null = null;
  private listeners = new Set<(e: StreamEvent) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private playing: string | null = null;
  private base = import.meta.env.BASE_URL;

  private async load(): Promise<RecordedIndex> {
    if (this.index) return this.index;
    const r = await fetch(`${this.base}recorded/index.json`);
    if (!r.ok) throw new ApiError('Recorded results are missing from this build.');
    this.index = (await r.json()) as RecordedIndex;
    return this.index;
  }

  private async fetchOne(scenarioId: string): Promise<ExperimentResult> {
    const idx = await this.load();
    const entry = idx.scenarios.find((s) => s.scenarioId === scenarioId);
    if (!entry) throw new ApiError(`No recorded experiment for ${scenarioId}`);
    const hit = this.cache.get(entry.id);
    if (hit) return hit;
    const r = await fetch(`${this.base}recorded/${entry.file}`);
    if (!r.ok) throw new ApiError(`Could not load recorded experiment ${entry.file}`);
    const e = (await r.json()) as ExperimentResult;
    this.cache.set(e.id, e);
    return e;
  }

  async loadConfig(): Promise<AppConfig> {
    return { profile: LOCAL_LIMITS, deployment: 'process', version: 'static', scenarios: SCENARIOS, metricDefinitions: METRIC_DEFINITIONS };
  }
  async listExperiments(): Promise<ExperimentSummary[]> {
    const idx = await this.load();
    const all = await Promise.all(idx.scenarios.map((s) => this.fetchOne(s.scenarioId)));
    return all.map(summarize);
  }
  async getExperiment(id: string): Promise<ExperimentResult> {
    await this.listExperiments();
    const e = this.cache.get(id);
    if (!e) throw new ApiError('experiment not found');
    return e;
  }
  async startExperiment(req: ExperimentRequest): Promise<{ id: string }> {
    const e = await this.fetchOne(req.scenarioId);
    this.replay(e);
    return { id: e.id };
  }
  async cancel(): Promise<void> {
    this.stopReplay('cancelled');
  }
  async reset(): Promise<void> {
    this.stopReplay('cancelled');
  }
  async restartService(): Promise<void> {
    throw new ApiError('Service restart is not available in the static recorded view.');
  }
  async topology(): Promise<TopologyResponse> {
    const now = Date.now();
    const services: ServiceHealth[] = SERVICE_NAMES.map((name) => ({
      name, status: 'unknown', latencyMs: null, pid: null, url: null, startedAt: null, restarts: 0, fault: null, inFlight: null, queueDepth: null, breakers: {}, lastChange: now,
    }));
    return { services, edges: [...SERVICE_EDGES], deployment: 'process' };
  }
  async report(id: string, format: 'json' | 'csv') {
    const e = await this.getExperiment(id);
    return format === 'json'
      ? { filename: `resiliencelab-${id}.json`, mime: 'application/json', content: JSON.stringify(e, null, 2) }
      : { filename: `resiliencelab-${id}.csv`, mime: 'text/csv', content: toCsv(e) };
  }

  subscribe(onEvent: (e: StreamEvent) => void, onConnection: (c: Connection) => void): () => void {
    this.listeners.add(onEvent);
    onConnection('static');
    return () => {
      this.listeners.delete(onEvent);
      this.stopReplay('cancelled');
    };
  }

  private emit(e: StreamEvent): void {
    for (const l of this.listeners) l(e);
  }

  /** Replays recorded per-bucket timelines at 4x speed: tick, event and progress messages are re-emitted. */
  private replay(e: ExperimentResult): void {
    this.stopReplay('cancelled');
    this.playing = e.id;
    const SPEED = 4;
    const runs = e.runs;
    const totalSec = runs.reduce((n, r) => n + r.durationSec, 0);
    let runIdx = 0;
    let i = 0;
    let elapsed = 0;
    const emitProgress = (status: 'running' | 'completed' | 'cancelled', phase: 'baseline' | 'fault' | 'recovery' | null) =>
      this.emit({ type: 'progress', data: { experimentId: e.id, status, stage: status === 'running' ? 'replaying recorded run' : status, runIndex: runIdx, runCount: runs.length, label: runs[Math.min(runIdx, runs.length - 1)]?.label ?? null, phase, elapsedSec: elapsed, totalSec } });
    emitProgress('running', null);
    this.timer = setInterval(() => {
      const run = runs[runIdx];
      if (!run) return this.finishReplay(e, emitProgress);
      const p = run.timeline[i];
      if (!p) {
        runIdx++;
        i = 0;
        if (runIdx >= runs.length) return this.finishReplay(e, emitProgress);
        return;
      }
      const tNow = p.t + 0.5;
      for (const ev of run.events) if (ev.t >= p.t && ev.t < tNow) this.emit({ type: 'event', data: { ...ev, experimentId: e.id, runId: run.runId } });
      this.emit({ type: 'tick', data: { experimentId: e.id, runId: run.runId, label: run.label, repeatIndex: run.repeatIndex, phase: p.phase, t: tNow, inFlight: p.inFlightMax, point: p } });
      elapsed += 0.5;
      emitProgress('running', p.phase);
      i++;
    }, 500 / SPEED);
  }

  private finishReplay(e: ExperimentResult, emitProgress: (s: 'completed', p: null) => void): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.playing = null;
    emitProgress('completed', null);
    this.emit({ type: 'experiment_done', data: summarize(e) });
  }

  private stopReplay(status: 'cancelled'): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    if (this.playing) this.emit({ type: 'progress', data: { experimentId: this.playing, status, stage: status, runIndex: 0, runCount: 0, label: null, phase: null, elapsedSec: 0, totalSec: 0 } });
    this.playing = null;
  }
}

export const backend: Backend = __STATIC__ ? new StaticBackend() : new LiveBackend();
export const IS_STATIC = __STATIC__;
