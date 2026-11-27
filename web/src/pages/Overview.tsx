import { useCompareSelection, go } from '../lib/route';
import { IS_STATIC } from '../api/backend';
import { useLab } from '../api/lab';
import { Card, Empty, PhaseChip, Skeleton, Stat } from '../components/ui';
import { ServiceCard } from '../components/ServiceCard';
import { ago } from '../lib/format';

export function Overview() {
  const { config, configError, health, progress, experiments, running } = useLab();
  const { select } = useCompareSelection();
  const recent = experiments.slice(0, 6);
  const pctDone = progress && progress.totalSec > 0 ? Math.min(100, (progress.elapsedSec / progress.totalSec) * 100) : 0;
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Overview</h1>
          <p>
            ResilienceLab injects real faults into four independently running HTTP services, replays equivalent workloads with and without resilience mechanisms, and reports what the measurements show, including where protection does not help.
          </p>
        </div>
        <a className="btn primary" href="#/demo">Run the guided demo</a>
      </div>

      {configError && !config && <div className="banner bad" role="alert">{configError}</div>}

      <Card title="Service health" actions={IS_STATIC ? <span className="badge warn">not live</span> : <a href="#/topology">Open topology</a>}>
        {IS_STATIC ? (
          <Empty>The static build has no running services. Run the project locally (<code>npm start</code>) or deploy it (see the repository docs) to see health data.</Empty>
        ) : health.length === 0 ? (
          <Skeleton lines={3} />
        ) : (
          <div className="grid g4">{health.map((s) => <ServiceCard key={s.name} s={s} />)}</div>
        )}
      </Card>

      <div className="grid g2">
        <Card title="Active experiment">
          {running && progress ? (
            <div className="stack">
              <div className="row">
                <PhaseChip phase={progress.phase} />
                <b>{progress.label ?? 'preparing'}</b>
                <span className="muted small">run {Math.min(progress.runIndex + 1, progress.runCount)} of {progress.runCount} · {progress.stage}</span>
              </div>
              <div className="progress" role="progressbar" aria-valuenow={Math.round(pctDone)} aria-valuemin={0} aria-valuemax={100} aria-label="Experiment progress"><div style={{ width: `${pctDone}%` }} /></div>
              <div className="row"><a href="#/lab">Watch live in the Experiment Lab</a></div>
            </div>
          ) : (
            <Empty>No experiment is running. <a href="#/lab">Open the Experiment Lab</a> or <a href="#/demo">start the guided demo</a>.</Empty>
          )}
        </Card>
        <Card title="System and limits">
          {config ? (
            <div className="grid g3">
              <Stat label="Profile" value={config.profile.name} />
              <Stat label="Max request rate" value={`${config.profile.maxRps}/s`} />
              <Stat label="Max in-flight" value={config.profile.maxInFlight} />
              <Stat label="Max run length" value={`${config.profile.maxRunSec}s`} />
              <Stat label="Max retries" value={config.profile.maxRetries} />
              <Stat label="Experiments kept" value={config.profile.maxStoredExperiments} />
            </div>
          ) : <Skeleton />}
          <p className="small muted" style={{ marginTop: 12 }}>These limits are enforced by the server, not just this form. Load and faults can only target the four bundled services.</p>
        </Card>
      </div>

      <Card title={IS_STATIC ? 'Recorded experiments' : 'Recent experiments'} actions={<a href="#/compare">All comparisons</a>}>
        {recent.length === 0 ? (
          <Empty>No experiments yet. Run one from the Experiment Lab.</Empty>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Scenario</th><th>Mode</th><th>Status</th><th>Headline</th><th>When</th><th /></tr></thead>
              <tbody>
                {recent.map((e) => (
                  <tr key={e.id}>
                    <td>{e.scenarioTitle}</td>
                    <td>{e.mode}</td>
                    <td><span className={`badge ${e.status === 'completed' ? 'ok' : e.status === 'running' ? 'info' : e.status === 'failed' ? 'bad' : 'warn'}`}>{e.status}</span></td>
                    <td className="small">{e.headline ?? 'n/a'}</td>
                    <td className="small muted">{ago(e.createdAt)}</td>
                    <td><button className="sm" onClick={() => { select(e.id); go('/compare'); }}>Open</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
