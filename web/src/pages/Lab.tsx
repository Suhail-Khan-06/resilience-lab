import { useEffect, useMemo, useRef, useState } from 'react';
import type { ExperimentMode, ExperimentParams, ExperimentRequest, MechanismSettings, ScenarioDef } from '@shared/types';
import { type ApiError, backend, IS_STATIC } from '../api/backend';
import { useLab } from '../api/lab';
import { EventTimeline, LiveRuns } from '../components/LiveRuns';
import { Banner, Card, NumberField, PhaseChip, Skeleton, Toggle } from '../components/ui';
import { go, useCompareSelection } from '../lib/route';

interface Form {
  mode: ExperimentMode;
  params: ExperimentParams;
  fault: { latencyMs: number; latencyJitterMs: number; errorRate: number; timeoutRate: number };
  crashDownMs: number;
  mech: MechanismSettings;
  repeats: number;
}

function formFor(s: ScenarioDef): Form {
  return {
    mode: 'compare',
    params: { ...s.defaults },
    fault: {
      latencyMs: s.defaults.fault?.latencyMs ?? s.faults[0]?.fault.latencyMs ?? 0,
      latencyJitterMs: s.defaults.fault?.latencyJitterMs ?? s.faults[0]?.fault.latencyJitterMs ?? 0,
      errorRate: s.defaults.fault?.errorRate ?? s.faults[0]?.fault.errorRate ?? 0,
      timeoutRate: s.defaults.fault?.timeoutRate ?? s.faults[0]?.fault.timeoutRate ?? 0,
    },
    crashDownMs: s.defaults.crashDownMs ?? s.crash?.downMs ?? 0,
    mech: JSON.parse(JSON.stringify(s.protected)) as MechanismSettings,
    repeats: 1,
  };
}

export function Lab() {
  const { config, progress, running, liveRuns, liveEvents, clearLive, experiments } = useLab();
  const { select } = useCompareSelection();
  const [scenarioId, setScenarioId] = useState<string>('payment-outage');
  const scenario = useMemo(() => config?.scenarios.find((s) => s.id === scenarioId) ?? null, [config, scenarioId]);
  const [form, setForm] = useState<Form | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [startedId, setStartedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const liveRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scenario) setForm(formFor(scenario));
  }, [scenario]);

  if (!config || !scenario || !form) return <><h1>Experiment Lab</h1><Skeleton lines={5} /></>;
  const lim = config.profile;
  const locked = IS_STATIC || running;
  const setP = <K extends keyof ExperimentParams>(k: K, v: ExperimentParams[K]) => setForm({ ...form, params: { ...form.params, [k]: v } });
  const setM = (patch: Partial<MechanismSettings>) => setForm({ ...form, mech: { ...form.mech, ...patch } });
  const m = form.mech;

  const request = (): ExperimentRequest => {
    const fault: Record<string, number> = {};
    if (scenario.faults.length) for (const [k, v] of Object.entries(form.fault)) if (Number.isFinite(v)) fault[k] = v;
    const { fault: _ignored, crashDownMs: _c, ...rest } = form.params;
    void _ignored; void _c;
    return {
      scenarioId: scenario.id,
      mode: form.mode,
      params: { ...rest, ...(scenario.faults.length ? { fault } : {}), ...(scenario.crash ? { crashDownMs: form.crashDownMs } : {}) },
      mechanisms: m,
      repeats: form.repeats,
    };
  };

  const start = async () => {
    setErrors([]);
    setBusy(true);
    try {
      clearLive();
      const { id } = await backend.startExperiment(request());
      setStartedId(id);
      setTimeout(() => liveRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 150);
    } catch (e) {
      const err = e as ApiError;
      setErrors(err.details?.length ? err.details : [err.message]);
    } finally {
      setBusy(false);
    }
  };
  const stop = async () => {
    if (!progress) return;
    try { await backend.cancel(progress.experimentId); } catch (e) { setErrors([(e as Error).message]); }
  };
  const globalControls = lim.globalControls;
  const reset = async () => {
    setBusy(true);
    setErrors([]);
    try {
      // On a public deployment a global reset would disrupt other visitors, so the button only clears this view.
      if (globalControls) await backend.reset();
      clearLive();
      setStartedId(null);
    } catch (e) { setErrors([(e as Error).message]); } finally { setBusy(false); }
  };

  const finished = startedId ? experiments.find((e) => e.id === startedId && e.status !== 'running') : undefined;
  const pctDone = progress && progress.totalSec > 0 ? Math.min(100, (progress.elapsedSec / progress.totalSec) * 100) : 0;
  const numberInvalid = Object.values(form.params).some((v) => typeof v === 'number' && !Number.isFinite(v));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Experiment Lab</h1>
          <p>Pick a scenario, tune the fault, workload and resilience mechanisms, then run it. Each run has a baseline, a fault and a recovery phase. Compare mode runs the same seeded workload twice: unprotected, then protected.</p>
        </div>
      </div>

      <div className="grid" style={{ gridTemplateColumns: 'minmax(240px, 300px) minmax(0, 1fr)' }}>
        <div className="stack" role="radiogroup" aria-label="Scenario">
          {config.scenarios.map((s) => (
            <button key={s.id} className="scn" role="radio" aria-checked={s.id === scenarioId} aria-pressed={s.id === scenarioId} disabled={running} onClick={() => setScenarioId(s.id)}>
              <b>{s.title}</b>
              <span>{s.summary}</span>
            </button>
          ))}
        </div>

        <div className="stack">
          <Card title={scenario.title}>
            <p>{scenario.summary}</p>
            <p className="small"><b>Hypothesis:</b> {scenario.hypothesis}</p>
            <div className="grid g3 small">
              <div><span className="phase-chip phase-baseline">baseline</span><p style={{ marginTop: 4 }}>{scenario.phaseNotes.baseline}</p></div>
              <div><span className="phase-chip phase-fault">fault</span><p style={{ marginTop: 4 }}>{scenario.phaseNotes.fault}</p></div>
              <div><span className="phase-chip phase-recovery">recovery</span><p style={{ marginTop: 4 }}>{scenario.phaseNotes.recovery}</p></div>
            </div>
          </Card>

          <Card
            title="Configuration"
            actions={
              <div className="row">
                <div className="seg" role="group" aria-label="Run mode">
                  {(['compare', 'unprotected', 'protected'] as const).map((md) => (
                    <button key={md} aria-pressed={form.mode === md} disabled={locked} onClick={() => setForm({ ...form, mode: md })}>{md}</button>
                  ))}
                </div>
              </div>
            }
          >
            {IS_STATIC && <Banner kind="static">Parameters are fixed in the static build: the recorded run used the values shown. Run the project locally to change them.</Banner>}
            <div className="stack" style={{ marginTop: IS_STATIC ? 12 : 0 }}>
              <fieldset disabled={locked}>
                <legend>Phases and workload</legend>
                <div className="fields">
                  <NumberField id="baselineSec" label="Baseline (s)" value={form.params.baselineSec} min={lim.minPhaseSec} max={lim.maxPhaseSec} onChange={(v) => setP('baselineSec', v)} />
                  <NumberField id="faultSec" label="Fault (s)" value={form.params.faultSec} min={lim.minPhaseSec} max={lim.maxPhaseSec} onChange={(v) => setP('faultSec', v)} />
                  <NumberField id="recoverySec" label="Recovery (s)" value={form.params.recoverySec} min={lim.minPhaseSec} max={lim.maxPhaseSec} onChange={(v) => setP('recoverySec', v)} />
                  <NumberField id="baseRps" label="Base rate (req/s)" value={form.params.baseRps} min={1} max={lim.maxRps} onChange={(v) => setP('baseRps', v)} />
                  <NumberField id="faultRps" label="Fault-phase rate (req/s)" value={form.params.faultRps} min={1} max={lim.maxRps} onChange={(v) => setP('faultRps', v)} />
                  <NumberField id="orderRatio" label="Order share" value={form.params.orderRatio} min={0} max={1} step={0.05} hint="POST /orders fraction" onChange={(v) => setP('orderRatio', v)} />
                  <NumberField id="clientTimeoutMs" label="Client timeout (ms)" value={form.params.clientTimeoutMs} min={lim.minTimeoutMs} max={lim.maxTimeoutMs} onChange={(v) => setP('clientTimeoutMs', v)} />
                  <NumberField id="maxInFlight" label="Max in-flight" value={form.params.maxInFlight} min={1} max={lim.maxInFlight} onChange={(v) => setP('maxInFlight', v)} />
                  <NumberField id="seed" label="Random seed" value={form.params.seed} min={0} max={4294967295} onChange={(v) => setP('seed', v)} />
                  <NumberField id="repeats" label="Trials per config" value={form.repeats} min={1} max={lim.maxRepeats} onChange={(v) => setForm({ ...form, repeats: v })} />
                </div>
              </fieldset>

              {(scenario.faults.length > 0 || scenario.crash) && (
                <fieldset disabled={locked}>
                  <legend>Fault injection{scenario.faults[0] ? ` on ${scenario.faults[0].service}` : scenario.crash ? ` on ${scenario.crash.service}` : ''}</legend>
                  <div className="fields">
                    {scenario.faults.length > 0 && (
                      <>
                        <NumberField id="f-latency" label="Added latency (ms)" value={form.fault.latencyMs} min={0} max={10000} onChange={(v) => setForm({ ...form, fault: { ...form.fault, latencyMs: v } })} />
                        <NumberField id="f-jitter" label="Latency jitter (ms)" value={form.fault.latencyJitterMs} min={0} max={5000} onChange={(v) => setForm({ ...form, fault: { ...form.fault, latencyJitterMs: v } })} />
                        <NumberField id="f-error" label="HTTP error rate" value={form.fault.errorRate} min={0} max={1} step={0.05} onChange={(v) => setForm({ ...form, fault: { ...form.fault, errorRate: v } })} />
                        <NumberField id="f-hang" label="Timeout (hang) rate" value={form.fault.timeoutRate} min={0} max={1} step={0.05} hint="accepted, never answered" onChange={(v) => setForm({ ...form, fault: { ...form.fault, timeoutRate: v } })} />
                      </>
                    )}
                    {scenario.crash && <NumberField id="f-crash" label="Crash downtime (ms)" value={form.crashDownMs} min={0} max={Math.min(lim.maxCrashDownMs, form.params.faultSec * 1000)} step={250} hint="SIGKILL then restart" onChange={(v) => setForm({ ...form, crashDownMs: v })} />}
                  </div>
                </fieldset>
              )}

              <fieldset disabled={locked}>
                <legend>Resilience mechanisms (protected configuration)</legend>
                <div className="stack">
                  <div className="fields">
                    <NumberField id="m-timeout" label="Call timeout (ms)" value={m.timeoutMs} min={lim.minTimeoutMs} max={lim.maxTimeoutMs} onChange={(v) => setM({ timeoutMs: v })} />
                    <NumberField id="m-otimeout" label="Order route timeout (ms)" value={m.orderRouteTimeoutMs} min={lim.minTimeoutMs} max={lim.maxTimeoutMs} onChange={(v) => setM({ orderRouteTimeoutMs: v })} />
                    <div className="field"><label>Graceful degradation</label><Toggle id="m-fallback" label="Stale cache + deferred payment" checked={m.fallback.enabled} onChange={(v) => setM({ fallback: { enabled: v } })} /></div>
                  </div>
                  <div>
                    <Toggle id="m-retry" label="Retries with exponential backoff and jitter" checked={m.retries.enabled} onChange={(v) => setM({ retries: { ...m.retries, enabled: v } })} />
                    <div className="fields" style={{ marginTop: 8 }}>
                      <NumberField id="r-max" label="Max retries" value={m.retries.maxRetries} min={0} max={lim.maxRetries} disabled={!m.retries.enabled} onChange={(v) => setM({ retries: { ...m.retries, maxRetries: v } })} />
                      <NumberField id="r-base" label="Backoff base (ms)" value={m.retries.baseMs} min={0} max={5000} disabled={!m.retries.enabled} onChange={(v) => setM({ retries: { ...m.retries, baseMs: v } })} />
                      <NumberField id="r-cap" label="Backoff cap (ms)" value={m.retries.capMs} min={0} max={30000} disabled={!m.retries.enabled} onChange={(v) => setM({ retries: { ...m.retries, capMs: v } })} />
                      <div className="field">
                        <label htmlFor="r-jitter">Jitter</label>
                        <select id="r-jitter" value={m.retries.jitter} disabled={!m.retries.enabled} onChange={(e) => setM({ retries: { ...m.retries, jitter: e.target.value as 'full' | 'none' } })}>
                          <option value="full">full</option>
                          <option value="none">none</option>
                        </select>
                      </div>
                      <NumberField id="r-budget" label="Retry budget" value={m.retries.budgetRatio ?? 0} min={0} max={1} step={0.05} hint="0 = no retries beyond the seed balance" disabled={!m.retries.enabled} onChange={(v) => setM({ retries: { ...m.retries, budgetRatio: v } })} />
                      <div className="field"><label>Layering</label><Toggle id="r-gw" label="Also retry gateway to order" checked={m.retries.retryAtGatewayOrder} disabled={!m.retries.enabled} onChange={(v) => setM({ retries: { ...m.retries, retryAtGatewayOrder: v } })} /></div>
                    </div>
                  </div>
                  <div>
                    <Toggle id="m-breaker" label="Circuit breaker" checked={m.breaker.enabled} onChange={(v) => setM({ breaker: { ...m.breaker, enabled: v } })} />
                    <div className="fields" style={{ marginTop: 8 }}>
                      <NumberField id="b-thr" label="Failure rate threshold" value={m.breaker.failureRateThreshold} min={0.05} max={1} step={0.05} disabled={!m.breaker.enabled} onChange={(v) => setM({ breaker: { ...m.breaker, failureRateThreshold: v } })} />
                      <NumberField id="b-min" label="Minimum calls" value={m.breaker.minimumCalls} min={1} max={200} disabled={!m.breaker.enabled} onChange={(v) => setM({ breaker: { ...m.breaker, minimumCalls: v } })} />
                      <NumberField id="b-win" label="Window size (calls)" value={m.breaker.windowSize} min={1} max={200} disabled={!m.breaker.enabled} onChange={(v) => setM({ breaker: { ...m.breaker, windowSize: v } })} />
                      <NumberField id="b-open" label="Open duration (ms)" value={m.breaker.openMs} min={100} max={30000} step={100} disabled={!m.breaker.enabled} onChange={(v) => setM({ breaker: { ...m.breaker, openMs: v } })} />
                      <NumberField id="b-half" label="Half-open probes" value={m.breaker.halfOpenMaxCalls} min={1} max={20} disabled={!m.breaker.enabled} onChange={(v) => setM({ breaker: { ...m.breaker, halfOpenMaxCalls: v } })} />
                    </div>
                  </div>
                  <div>
                    <Toggle id="m-bulk" label="Bulkhead concurrency isolation" checked={m.bulkhead.enabled} onChange={(v) => setM({ bulkhead: { ...m.bulkhead, enabled: v } })} />
                    <div className="fields" style={{ marginTop: 8 }}>
                      <NumberField id="bh-cat" label="Catalog route max" value={m.bulkhead.catalogMax} min={1} max={256} disabled={!m.bulkhead.enabled} onChange={(v) => setM({ bulkhead: { ...m.bulkhead, catalogMax: v } })} />
                      <NumberField id="bh-ord" label="Order route max" value={m.bulkhead.orderMax} min={1} max={256} disabled={!m.bulkhead.enabled} onChange={(v) => setM({ bulkhead: { ...m.bulkhead, orderMax: v } })} />
                      <NumberField id="bh-pay" label="Payment calls max" value={m.bulkhead.paymentMax} min={1} max={256} disabled={!m.bulkhead.enabled} onChange={(v) => setM({ bulkhead: { ...m.bulkhead, paymentMax: v } })} />
                    </div>
                  </div>
                  <div>
                    <Toggle id="m-rl" label="Token bucket rate limiter (gateway ingress)" checked={m.rateLimit.enabled} onChange={(v) => setM({ rateLimit: { ...m.rateLimit, enabled: v } })} />
                    <div className="fields" style={{ marginTop: 8 }}>
                      <NumberField id="rl-rate" label="Sustained rate (req/s)" value={m.rateLimit.ratePerSec} min={1} max={5000} disabled={!m.rateLimit.enabled} onChange={(v) => setM({ rateLimit: { ...m.rateLimit, ratePerSec: v } })} />
                      <NumberField id="rl-burst" label="Burst (tokens)" value={m.rateLimit.burst} min={1} max={5000} disabled={!m.rateLimit.enabled} onChange={(v) => setM({ rateLimit: { ...m.rateLimit, burst: v } })} />
                    </div>
                  </div>
                  <details className="small">
                    <summary>Unprotected baseline preset (fixed per scenario: {scenario.labels.unprotected})</summary>
                    <pre className="mono" style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(scenario.unprotected, null, 1)}</pre>
                  </details>
                </div>
              </fieldset>

              {errors.length > 0 && (
                <Banner kind="bad">
                  <b>The server rejected this configuration:</b>
                  <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
                </Banner>
              )}
              <div className="row">
                <button className="primary" onClick={start} disabled={busy || running || numberInvalid}>{IS_STATIC ? 'Replay recorded run' : 'Start experiment'}</button>
                <button className="danger" onClick={stop} disabled={!running}>Stop</button>
                <button onClick={reset} disabled={busy || (!globalControls && running)} title={globalControls ? 'Cancel anything running, clear all faults and restart crashed services' : 'Clears the charts on this page. Global reset is disabled on the public deployment.'}>{globalControls ? 'Reset services' : 'Clear view'}</button>
                {numberInvalid && <span className="small" style={{ color: 'var(--bad)' }}>Fill in every numeric field.</span>}
              </div>
            </div>
          </Card>
        </div>
      </div>

      <div ref={liveRef} style={{ scrollMarginTop: 12 }} />
      {(running || progress) && (
        <Card title="Run status">
          <div className="stack">
            <div className="row">
              <span className={`badge ${progress?.status === 'running' ? 'info' : progress?.status === 'completed' ? 'ok' : 'warn'}`}>{progress?.status}</span>
              <PhaseChip phase={progress?.phase ?? null} />
              {progress?.label && <b>{progress.label}</b>}
              <span className="muted small">{progress?.stage} · run {Math.min((progress?.runIndex ?? 0) + 1, progress?.runCount ?? 1)} of {progress?.runCount}</span>
            </div>
            <div className="progress" role="progressbar" aria-valuenow={Math.round(pctDone)} aria-valuemin={0} aria-valuemax={100} aria-label="Experiment progress"><div style={{ width: `${running ? pctDone : progress?.status === 'completed' ? 100 : pctDone}%` }} /></div>
            {finished && (
              <div className="row">
                <span>{finished.status === 'completed' ? 'Experiment finished.' : `Experiment ${finished.status}.`} {finished.headline}</span>
                <button className="primary sm" onClick={() => { select(finished.id); go('/compare'); }}>Open comparison</button>
              </div>
            )}
          </div>
        </Card>
      )}

      <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
        <h2>Live metrics</h2>
        <LiveRuns runs={liveRuns} names={scenario.labels} />
        <Card title="Experiment timeline"><EventTimeline events={liveEvents} /></Card>
      </div>
    </>
  );
}
