import { useEffect, useRef, useState } from 'react';
import type { ExperimentResult, Phase } from '@shared/types';
import { type ApiError, backend, IS_STATIC } from '../api/backend';
import { useLab } from '../api/lab';
import { EventTimeline, LiveRuns } from '../components/LiveRuns';
import { Banner, Card, PhaseChip } from '../components/ui';
import { go, useCompareSelection } from '../lib/route';

const NARRATION: Record<Phase, { title: string; body: string }> = {
  baseline: { title: 'Baseline: everything healthy', body: 'Traffic flows gateway to catalog and order to payment. Strict success is near 100% for both configurations. This is the reference the recovery time is measured against.' },
  fault: { title: 'Fault: payment returns HTTP 503', body: 'Every charge fails. Unprotected, each order surfaces the error and keeps calling payment. Protected, retries are bounded, the circuit breaker opens and sheds load from payment, and orders are accepted as deferred (degraded) instead of failing. Catalog reads are unaffected in both.' },
  recovery: { title: 'Recovery: payment is healthy again', body: 'The fault is removed. Unprotected recovers as soon as payment answers. Protected has to wait for the breaker\'s open window and half-open probes before charging again: that is the cost of protection, and it is measured.' },
};

export function Demo() {
  const { progress, running, liveRuns, liveEvents, clearLive, experiments, config } = useLab();
  const { select } = useCompareSelection();
  const [startedId, setStartedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ExperimentResult | null>(null);
  const [busy, setBusy] = useState(false);
  const fetched = useRef<string | null>(null);

  const start = async () => {
    setError(null);
    setResult(null);
    setBusy(true);
    clearLive();
    try {
      const lim = config?.profile;
      const { id } = await backend.startExperiment({
        scenarioId: 'payment-outage',
        mode: 'compare',
        params: { baselineSec: 4, faultSec: lim && lim.maxPhaseSec < 8 ? lim.maxPhaseSec : 8, recoverySec: 6 },
      });
      setStartedId(id);
      fetched.current = null;
    } catch (e) {
      setError((e as ApiError).details?.[0] ?? (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const done = startedId ? experiments.find((e) => e.id === startedId && e.status !== 'running') : undefined;
  useEffect(() => {
    if (done && fetched.current !== done.id) {
      fetched.current = done.id;
      backend.getExperiment(done.id).then(setResult).catch((e: Error) => setError(e.message));
    }
  }, [done]);

  const phase = progress?.phase ?? null;
  const narr = phase ? NARRATION[phase] : null;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Guided demo: payment outage</h1>
          <p>One click runs the same seeded workload twice, first unprotected and then protected, while payment is made to fail. It takes about a minute. {IS_STATIC ? 'In this static build it replays a recorded run.' : 'The services are live and the narration follows the real phase of the run.'}</p>
        </div>
        <button className="primary" onClick={start} disabled={busy || running}>{IS_STATIC ? 'Replay recorded demo' : running ? 'Demo running...' : 'Start the demo'}</button>
      </div>
      {IS_STATIC && <Banner kind="static">Replay of a recorded run, not live infrastructure.</Banner>}
      {error && <Banner kind="bad">{error}</Banner>}

      <div className="grid g2">
        <Card title="What is happening">
          {narr ? (
            <div className="stack" aria-live="polite">
              <div className="row"><PhaseChip phase={phase} /><b>{progress?.label}</b><span className="small muted">run {Math.min((progress?.runIndex ?? 0) + 1, progress?.runCount ?? 2)} of {progress?.runCount ?? 2}</span></div>
              <h3>{narr.title}</h3>
              <p>{narr.body}</p>
            </div>
          ) : (
            <p className="muted">{running ? 'Preparing services and warming connections...' : result ? 'Run finished. Takeaways are below.' : 'Press the button to begin. Nothing runs until you do.'}</p>
          )}
        </Card>
        <Card title="Events"><EventTimeline events={liveEvents} /></Card>
      </div>

      <LiveRuns runs={liveRuns} />

      {result?.comparison && (
        <Card title="Takeaways from this run" actions={<button className="primary" onClick={() => { select(result.id); go('/compare'); }}>Open full comparison</button>}>
          <ul style={{ paddingLeft: 18, margin: 0 }}>{result.comparison.conclusions.map((c, i) => <li key={i}>{c}</li>)}</ul>
          {result.comparison.tradeoffs.length > 0 && <><h3 style={{ margin: '12px 0 6px' }}>Trade-offs</h3><ul style={{ paddingLeft: 18, margin: 0 }}>{result.comparison.tradeoffs.map((c, i) => <li key={i}>{c}</li>)}</ul></>}
        </Card>
      )}
    </>
  );
}
