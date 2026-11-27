import { useMemo } from 'react';
import type { TimelineEvent } from '@shared/types';
import type { LiveRun } from '../api/lab';
import { ConcurrencyChart, LatencyChart, OutcomeLegend, PhaseLegend, ThroughputChart } from './charts';
import { Card, Empty } from './ui';

const LABEL = { unprotected: 'Unprotected', protected: 'Protected' } as const;

export function LiveRunPanel({ run, names }: { run: LiveRun; names?: { unprotected: string; protected: string } }) {
  const points = useMemo(() => run.ticks.map((t) => t.point), [run.ticks]);
  const last = run.ticks[run.ticks.length - 1];
  const title = `${names?.[run.label] ?? LABEL[run.label]}${run.repeatIndex > 0 ? ` (trial ${run.repeatIndex + 1})` : ''}`;
  return (
    <Card title={title} actions={last && <span className="badge info">in flight now: {last.inFlight}</span>}>
      <div className="stack">
        <ThroughputChart points={points} />
        <LatencyChart points={points} />
        <ConcurrencyChart points={points} />
      </div>
    </Card>
  );
}

export function LiveRuns({ runs, names }: { runs: LiveRun[]; names?: { unprotected: string; protected: string } }) {
  if (runs.length === 0) return <Empty>Live charts appear here as soon as an experiment starts streaming metrics.</Empty>;
  const latestByLabel = new Map<string, LiveRun>();
  for (const r of runs) latestByLabel.set(`${r.label}`, r); // show the most recent run of each configuration
  const shown = [...latestByLabel.values()].sort((a) => (a.label === 'unprotected' ? -1 : 1));
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <OutcomeLegend />
        <PhaseLegend />
      </div>
      <div className={`grid ${shown.length > 1 ? 'g2' : ''}`}>
        {shown.map((r) => <LiveRunPanel key={r.runId} run={r} names={names} />)}
      </div>
    </div>
  );
}

export function EventTimeline({ events }: { events: Array<TimelineEvent & { runId?: string }> }) {
  if (events.length === 0) return <Empty>No events yet.</Empty>;
  return (
    <ol className="tl" aria-label="Experiment timeline" aria-live="polite">
      {[...events].reverse().map((e, i) => (
        <li key={`${e.t}-${i}`}>
          <span className="t">{e.t.toFixed(1)}s</span>
          <span className={`k-${e.kind}`}>
            {e.runId && <span className="muted small">[{e.runId.split('-').slice(-2).join('#')}] </span>}
            {e.message}
          </span>
        </li>
      ))}
    </ol>
  );
}
