import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AppConfig, ExperimentSummary, ProgressMessage, ServiceHealth, StreamEvent, TickMessage, TimelineEvent } from '@shared/types';
import { backend, type Connection } from './backend';

export interface LiveRun {
  runId: string;
  label: 'unprotected' | 'protected';
  repeatIndex: number;
  ticks: TickMessage[];
}

export interface LabState {
  config: AppConfig | null;
  configError: string | null;
  connection: Connection;
  health: ServiceHealth[];
  progress: ProgressMessage | null;
  /** Live data of the experiment currently (or most recently) running in this browser session. */
  liveExperimentId: string | null;
  liveRuns: LiveRun[];
  liveEvents: Array<TimelineEvent & { runId: string }>;
  experiments: ExperimentSummary[];
  refreshExperiments: () => Promise<void>;
  clearLive: () => void;
  running: boolean;
}

const Ctx = createContext<LabState | null>(null);

export function LabProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [health, setHealth] = useState<ServiceHealth[]>([]);
  const [progress, setProgress] = useState<ProgressMessage | null>(null);
  const [liveExperimentId, setLiveId] = useState<string | null>(null);
  const [liveRuns, setLiveRuns] = useState<LiveRun[]>([]);
  const [liveEvents, setLiveEvents] = useState<Array<TimelineEvent & { runId: string }>>([]);
  const [experiments, setExperiments] = useState<ExperimentSummary[]>([]);
  const liveIdRef = useRef<string | null>(null);

  const refreshExperiments = useCallback(async () => {
    try {
      setExperiments(await backend.listExperiments());
    } catch {
      /* shown through connection state */
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const tryLoad = () =>
      backend
        .loadConfig()
        .then((c) => {
          if (!cancelled) {
            setConfig(c);
            setConfigError(null);
          }
        })
        .catch((e: Error) => {
          if (cancelled) return;
          setConfigError(e.message);
          setTimeout(tryLoad, 3000);
        });
    void tryLoad();
    void refreshExperiments();
    return () => {
      cancelled = true;
    };
  }, [refreshExperiments]);

  useEffect(() => {
    const onEvent = (e: StreamEvent) => {
      switch (e.type) {
        case 'health':
          setHealth(e.data);
          break;
        case 'progress': {
          setProgress(e.data);
          if (e.data.experimentId !== liveIdRef.current) {
            liveIdRef.current = e.data.experimentId;
            setLiveId(e.data.experimentId);
            setLiveRuns([]);
            setLiveEvents([]);
          }
          break;
        }
        case 'tick': {
          const t = e.data;
          if (t.experimentId !== liveIdRef.current) {
            liveIdRef.current = t.experimentId;
            setLiveId(t.experimentId);
            setLiveRuns([]);
            setLiveEvents([]);
          }
          setLiveRuns((prev) => {
            const i = prev.findIndex((r) => r.runId === t.runId);
            if (i === -1) return [...prev, { runId: t.runId, label: t.label, repeatIndex: t.repeatIndex, ticks: [t] }];
            const copy = prev.slice();
            const cur = copy[i]!;
            copy[i] = { ...cur, ticks: [...cur.ticks, t].slice(-600) };
            return copy;
          });
          break;
        }
        case 'event':
          setLiveEvents((prev) => [...prev, { ...e.data }].slice(-300));
          break;
        case 'experiment_done':
          void refreshExperiments();
          break;
        default:
          break;
      }
    };
    return backend.subscribe(onEvent, setConnection);
  }, [refreshExperiments]);

  const clearLive = useCallback(() => {
    liveIdRef.current = null;
    setLiveId(null);
    setLiveRuns([]);
    setLiveEvents([]);
    setProgress(null);
  }, []);

  const running = progress?.status === 'running';
  const value = useMemo<LabState>(
    () => ({ config, configError, connection, health, progress, liveExperimentId, liveRuns, liveEvents, experiments, refreshExperiments, clearLive, running }),
    [config, configError, connection, health, progress, liveExperimentId, liveRuns, liveEvents, experiments, refreshExperiments, clearLive, running],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLab(): LabState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useLab must be used inside LabProvider');
  return v;
}
