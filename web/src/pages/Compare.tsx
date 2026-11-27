import { useEffect, useMemo, useState } from 'react';
import type { ExperimentResult, ExperimentSummary, Outcome, RunResult } from '@shared/types';
import { OUTCOMES } from '@shared/types';
import { backend } from '../api/backend';
import { useLab } from '../api/lab';
import { GroupedBars, OutcomeShareBars, OverlayTimeline, PhaseLegend } from '../components/charts';
import { Banner, Card, Empty, Skeleton } from '../components/ui';
import { EventTimeline } from '../components/LiveRuns';
import { ago, download, fmtMetric } from '../lib/format';
import { useCompareSelection } from '../lib/route';

const median = (v: Array<number | null>): number | null => {
  const n = v.filter((x): x is number => x !== null).sort((a, b) => a - b);
  if (!n.length) return null;
  const m = Math.floor(n.length / 2);
  return n.length % 2 ? n[m]! : (n[m - 1]! + n[m]!) / 2;
};

export function Compare() {
  const { experiments } = useLab();
  const { selectedId, select } = useCompareSelection();
  const done = useMemo(() => experiments.filter((e) => e.status !== 'running' && e.runs > 0), [experiments]);
  const [exp, setExp] = useState<ExperimentResult | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [err, setErr] = useState<string | null>(null);

  const id = selectedId ?? done.find((e) => e.mode === 'compare' && e.status === 'completed')?.id ?? done[0]?.id ?? null;

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    setState('loading');
    backend.getExperiment(id).then((e) => { if (!cancelled) { setExp(e); setState('idle'); } }).catch((e: Error) => { if (!cancelled) { setErr(e.message); setState('error'); } });
    return () => { cancelled = true; };
  }, [id]);

  const downloadReport = async (format: 'json' | 'csv') => {
    if (!exp) return;
    try {
      const r = await backend.report(exp.id, format);
      download(r.filename, r.mime, r.content);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Benchmark Comparison</h1>
          <p>Equivalent seeded workloads, run without and with resilience mechanisms. Strict success never counts degraded or rejected responses, and success latency never includes fast failures.</p>
        </div>
        {done.length > 0 && (
          <div className="field" style={{ minWidth: 280 }}>
            <label htmlFor="exp-select">Experiment</label>
            <select id="exp-select" value={id ?? ''} onChange={(e) => select(e.target.value)}>
              {done.map((e: ExperimentSummary) => <option key={e.id} value={e.id}>{e.scenarioTitle} · {e.mode} · {e.status} · {ago(e.createdAt)}</option>)}
            </select>
          </div>
        )}
      </div>

      {!id && <Empty>No completed experiments yet. Run one in the <a href="#/lab">Experiment Lab</a> or start the <a href="#/demo">guided demo</a>.</Empty>}
      {state === 'loading' && <Skeleton lines={6} />}
      {state === 'error' && <Banner kind="bad">{err}</Banner>}
      {exp && state !== 'loading' && <Report exp={exp} onDownload={downloadReport} err={err} />}
    </>
  );
}

function sumCounts(runs: RunResult[]): Record<Outcome, number> {
  const out = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<Outcome, number>;
  for (const r of runs) for (const o of OUTCOMES) out[o] += r.phases.fault.counts[o];
  return out;
}

function Report({ exp, onDownload, err }: { exp: ExperimentResult; onDownload: (f: 'json' | 'csv') => void; err: string | null }) {
  const c = exp.comparison;
  const u = exp.runs.filter((r) => r.label === 'unprotected' && r.status === 'completed');
  const p = exp.runs.filter((r) => r.label === 'protected' && r.status === 'completed');
  const labels = c?.labels ?? { unprotected: 'Unprotected', protected: 'Protected' };
  const firstU = u[0];
  const firstP = p[0];
  const m = (key: string) => c?.metrics.find((x) => x.key === key);
  const lat = (['p50', 'p95', 'p99'] as const).map((k) => ({ name: k.toUpperCase(), unprotected: m(`fault.${k}`)?.unprotected.median ?? null, protected: m(`fault.${k}`)?.protected.median ?? null }));
  const rates = [
    { name: 'Strict success', f: (r: RunResult) => r.phases.fault.successRate },
    { name: 'Availability', f: (r: RunResult) => r.phases.fault.availability },
    { name: 'Errors', f: (r: RunResult) => r.phases.fault.errorRate },
    { name: 'Timeouts', f: (r: RunResult) => r.phases.fault.timeoutRate },
    { name: 'Rejections', f: (r: RunResult) => r.phases.fault.rejectionRate },
  ].map((x) => {
    const a = median(u.map(x.f));
    const b = median(p.map(x.f));
    return { name: x.name, unprotected: a === null ? null : a * 100, protected: b === null ? null : b * 100 };
  });
  const thr = [
    { name: 'Offered req/s', f: (r: RunResult) => r.phases.fault.rps },
    { name: 'Goodput (successful req/s)', f: (r: RunResult) => r.phases.fault.goodputRps },
  ].map((x) => ({ name: x.name, unprotected: median(u.map(x.f)), protected: median(p.map(x.f)) }));
  const shareRows = [
    { name: labels.unprotected.slice(0, 18), counts: sumCounts(u) },
    { name: labels.protected.slice(0, 18), counts: sumCounts(p) },
  ].filter((r) => OUTCOMES.some((o) => r.counts[o] > 0)).map((r) => ({ name: r.name, ...r.counts }));
  const rec = [
    { name: 'Recovery time (s)', unprotected: m('recovery')?.unprotected.median ?? null, protected: m('recovery')?.protected.median ?? null },
  ];
  const transitions = p.flatMap((r) => r.breakerTransitions.map((t) => ({ ...t, trial: r.repeatIndex + 1 }))).concat(u.flatMap((r) => r.breakerTransitions.map((t) => ({ ...t, trial: r.repeatIndex + 1 }))));

  return (
    <>
      <Card
        title={`${exp.scenarioTitle} (${exp.mode})`}
        actions={
          <>
            <button onClick={() => onDownload('json')}>Download JSON</button>
            <button onClick={() => onDownload('csv')}>Download CSV</button>
          </>
        }
      >
        <div className="row small muted">
          <span>status: <b>{exp.status}</b></span>
          <span>seed {exp.params.seed}</span>
          <span>{exp.repeats} trial(s) per configuration</span>
          <span>{exp.environment.cpuCount} CPU · {exp.environment.node} · {exp.environment.platform} · {exp.environment.profile} profile</span>
        </div>
        {err && <Banner kind="bad">{err}</Banner>}
        {exp.status !== 'completed' && <Banner kind="warn">This experiment is {exp.status}{exp.error ? `: ${exp.error}` : ''}. Results are partial.</Banner>}
      </Card>

      {!c ? (
        <Empty>This experiment ran a single configuration, so there is nothing to compare. Run it in <b>compare</b> mode to see protected versus unprotected results.</Empty>
      ) : (
        <>
          <Card title="What the measurements show">
            <ul className="prose" style={{ paddingLeft: 18, margin: 0 }}>
              {c.conclusions.map((x, i) => <li key={i}>{x}</li>)}
            </ul>
            {c.tradeoffs.length > 0 && (
              <>
                <h3 style={{ margin: '14px 0 6px' }}>Trade-offs and unexpected results</h3>
                <ul style={{ paddingLeft: 18, margin: 0 }}>{c.tradeoffs.map((x, i) => <li key={i}>{x}</li>)}</ul>
              </>
            )}
            <h3 style={{ margin: '14px 0 6px' }}>Caveats</h3>
            <ul className="small muted" style={{ paddingLeft: 18, margin: 0 }}>{c.caveats.map((x, i) => <li key={i}>{x}</li>)}</ul>
          </Card>

          <div className="grid g2">
            <Card title="Latency of successful requests (fault phase)"><GroupedBars data={lat} unit="ms" labels={labels} /><p className="small muted">Median over {c.trials} trial(s). Failures and rejections are excluded.</p></Card>
            <Card title="Outcome mix (fault phase)"><OutcomeShareBars rows={shareRows} /><p className="small muted">Share of requests by client-observed outcome. Degraded and rejected are not successes.</p></Card>
            <Card title="Success, availability, error, timeout and rejection rates (fault phase)"><GroupedBars data={rates} unit="%" labels={labels} /></Card>
            <Card title="Throughput (fault phase)"><GroupedBars data={thr} unit="req/s" labels={labels} /><p className="small muted">Goodput counts strict successes only.</p></Card>
          </div>

          {firstU && firstP && (
            <Card title="Strict success rate over time" actions={<PhaseLegend />}>
              <OverlayTimeline series={[{ key: 'u', label: labels.unprotected, color: 'var(--c-unprotected)', points: firstU.timeline }, { key: 'p', label: labels.protected, color: 'var(--c-protected)', points: firstP.timeline }]} />
              <p className="small muted">Per 0.5 s bucket by request issue time (trial 1). Gaps mean no requests were issued in that bucket.</p>
            </Card>
          )}

          <div className="grid g2">
            <Card title="Recovery analysis">
              <GroupedBars data={rec} unit="s" labels={labels} height={150} />
              <ul className="small" style={{ paddingLeft: 18 }}>
                {[...u, ...p].map((r) => <li key={r.runId}><b>{r.label}{exp.repeats > 1 ? ` #${r.repeatIndex + 1}` : ''}:</b> {r.recoveryTimeSec === null ? 'never recovered. ' : `${r.recoveryTimeSec.toFixed(1)} s. `}<span className="muted">{r.recoveryNote}</span></li>)}
              </ul>
            </Card>
            <Card title="Circuit breaker transitions">
              {transitions.length === 0 ? <Empty>No breaker transitions (breaker disabled or never tripped).</Empty> : (
                <div className="table-wrap"><table><thead><tr><th>t</th><th>Edge</th><th>Change</th><th>Reason</th></tr></thead><tbody>
                  {transitions.slice(0, 40).map((t, i) => <tr key={i}><td className="mono">{t.t.toFixed(1)}s</td><td>{t.service} to {t.target}</td><td>{t.from} to {t.to}</td><td className="small">{t.reason}</td></tr>)}
                </tbody></table></div>
              )}
            </Card>
          </div>

          <Card title="All metrics">
            <div className="table-wrap">
              <table>
                <thead><tr><th>Metric</th><th className="num">{labels.unprotected}</th><th className="num">{labels.protected}</th><th>Verdict</th></tr></thead>
                <tbody>
                  {c.metrics.map((x) => (
                    <tr key={x.key}>
                      <td>{x.label}</td>
                      <td className="num">{x.unprotected.neverRecovered ? 'never recovered' : fmtMetric(x.unit, x.unprotected.median)}{c.trials > 1 && x.unprotected.min !== null && <div className="small muted">{fmtMetric(x.unit, x.unprotected.min)} to {fmtMetric(x.unit, x.unprotected.max)}</div>}</td>
                      <td className="num">{x.protected.neverRecovered ? 'never recovered' : fmtMetric(x.unit, x.protected.median)}{c.trials > 1 && x.protected.min !== null && <div className="small muted">{fmtMetric(x.unit, x.protected.min)} to {fmtMetric(x.unit, x.protected.max)}</div>}</td>
                      <td className={`verdict-${x.verdict}`}>{x.higherIsBetter === null ? 'descriptive' : x.verdict === 'inconclusive' ? 'inconclusive (trial ranges overlap)' : `${x.verdict}${x.verdict === 'better' || x.verdict === 'worse' ? ' (protected)' : ''}`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}

      <div className="grid g2">
        <Card title="Runs and sample sizes">
          <div className="table-wrap"><table><thead><tr><th>Run</th><th>Status</th><th className="num">Requests</th><th className="num">Fault-phase n</th><th className="num">Peak concurrency</th><th className="num">Client-dropped</th></tr></thead><tbody>
            {exp.runs.map((r) => <tr key={r.runId}><td>{r.label} #{r.repeatIndex + 1}</td><td>{r.status}</td><td className="num">{r.overall.total}</td><td className="num">{r.phases.fault.total}</td><td className="num">{r.peakConcurrency}</td><td className="num">{r.clientDropped}</td></tr>)}
          </tbody></table></div>
          <p className="small muted" style={{ marginTop: 8 }}>Each run also sent {exp.runs[0]?.warmupRequests ?? 0} unmeasured warm-up requests.</p>
        </Card>
        <Card title="Limitations of this measurement">
          <ul className="small" style={{ paddingLeft: 18, margin: 0 }}>{exp.limitations.map((x, i) => <li key={i}>{x}</li>)}</ul>
        </Card>
      </div>

      {exp.runs[0] && <Card title={`Timeline of events (${exp.runs[0].label}, trial 1)`}><EventTimeline events={exp.runs[0].events} /></Card>}
      {exp.runs.find((r) => r.label === 'protected') && exp.runs[0]?.label !== 'protected' && <Card title="Timeline of events (protected, trial 1)"><EventTimeline events={exp.runs.find((r) => r.label === 'protected')!.events} /></Card>}
    </>
  );
}
