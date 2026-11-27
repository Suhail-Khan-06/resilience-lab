import { Area, AreaChart, Bar, BarChart, CartesianGrid, Legend as RLegend, Line, LineChart, ReferenceArea, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { Phase, TimelinePoint } from '@shared/types';
import { Legend } from './ui';

export const OUTCOME_COLORS = {
  success: 'var(--c-success)',
  degraded: 'var(--c-degraded)',
  failed: 'var(--c-failed)',
  timeout: 'var(--c-timeout)',
  rate_limited: 'var(--c-limited)',
  rejected: 'var(--c-rejected)',
} as const;

export const OUTCOME_LABELS: Record<keyof typeof OUTCOME_COLORS, string> = {
  success: 'Success',
  degraded: 'Degraded (fallback)',
  failed: 'Failed',
  timeout: 'Timeout',
  rate_limited: 'Rate limited (429)',
  rejected: 'Rejected (breaker/bulkhead)',
};

const PHASE_FILL: Record<Phase, string> = { baseline: 'var(--c-success)', fault: 'var(--c-failed)', recovery: 'var(--c-degraded)' };
const AXIS = { fontSize: 11, fill: 'var(--text-3)' } as const;
const GRID = 'var(--border)';

/** Contiguous phase bands along the time axis, for ReferenceArea shading. */
export function phaseBands(points: Array<{ t: number; phase: Phase }>, step = 0.5): Array<{ x1: number; x2: number; phase: Phase }> {
  const bands: Array<{ x1: number; x2: number; phase: Phase }> = [];
  for (const p of points) {
    const last = bands[bands.length - 1];
    if (last && last.phase === p.phase) last.x2 = p.t + step;
    else bands.push({ x1: p.t, x2: p.t + step, phase: p.phase });
  }
  return bands;
}

const tipStyle = { background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 6, fontSize: 12, color: 'var(--text)' };

export function Bands({ points }: { points: Array<{ t: number; phase: Phase }> }) {
  return (
    <>
      {phaseBands(points).map((b, i) => (
        <ReferenceArea key={i} x1={b.x1} x2={b.x2} fill={PHASE_FILL[b.phase]} fillOpacity={b.phase === 'fault' ? 0.1 : 0.05} stroke="none" ifOverflow="hidden" />
      ))}
    </>
  );
}

const rate = (n: number) => n * 2; // 500 ms buckets -> per second

export function ThroughputChart({ points, height = 190 }: { points: TimelinePoint[]; height?: number }) {
  const data = points.map((p) => ({ t: p.t, success: rate(p.success), degraded: rate(p.degraded), failed: rate(p.failed), timeout: rate(p.timeout), rate_limited: rate(p.rate_limited), rejected: rate(p.rejected), phase: p.phase }));
  return (
    <div role="img" aria-label="Requests per second by outcome over time">
      <div className="chart-title">Requests per second, by outcome</div>
      <ResponsiveContainer width="100%" height={height}>
        <AreaChart data={data} margin={{ top: 4, right: 8, bottom: 0, left: -12 }}>
          <CartesianGrid stroke={GRID} strokeDasharray="3 3" />
          <XAxis dataKey="t" type="number" domain={['dataMin', 'dataMax']} tick={AXIS} tickFormatter={(v: number) => `${v.toFixed(0)}s`} />
          <YAxis tick={AXIS} allowDecimals={false} />
          <Tooltip contentStyle={tipStyle} formatter={(v: unknown, k: unknown) => [`${Number(v).toFixed(1)} /s`, OUTCOME_LABELS[k as keyof typeof OUTCOME_LABELS] ?? String(k)]} labelFormatter={(t: unknown) => `t = ${Number(t).toFixed(1)} s`} />
          <Bands points={data} />
          {(Object.keys(OUTCOME_COLORS) as Array<keyof typeof OUTCOME_COLORS>).map((k) => (
            <Area key={k} type="monotone" dataKey={k} stackId="1" stroke={OUTCOME_COLORS[k]} fill={OUTCOME_COLORS[k]} fillOpacity={0.75} isAnimationActive={false} />
          ))}
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

export function LatencyChart({ points, height = 160 }: { points: TimelinePoint[]; height?: number }) {
  const data = points.map((p) => ({ t: p.t, p50: p.p50Success, p95: p.p95Success, phase: p.phase }));
  return (
    <div role="img" aria-label="Latency of successful requests over time">
      <div className="chart-title">Latency of successful requests (ms)</div>
      <ResponsiveContainer width="100%" height={height}>
        <LineChart data={data} margin={{ top: 4, right: 8, bottom: 0, left: -12 }}>
          <CartesianGrid stroke={GRID} strokeDasharray="3 3" />
          <XAxis dataKey="t" type="number" domain={['dataMin', 'dataMax']} tick={AXIS} tickFormatter={(v: number) => `${v.toFixed(0)}s`} />
          <YAxis tick={AXIS} />
          <Tooltip contentStyle={tipStyle} formatter={(v: unknown, k: unknown) => [v === null || v === undefined ? 'no successes' : `${Number(v).toFixed(0)} ms`, String(k).toUpperCase()]} labelFormatter={(t: unknown) => `t = ${Number(t).toFixed(1)} s`} />
          <Bands points={data} />
          <Line type="monotone" dataKey="p50" stroke="var(--c-protected)" strokeWidth={2} dot={false} isAnimationActive={false} connectNulls={false} />
          <Line type="monotone" dataKey="p95" stroke="var(--c-degraded)" strokeWidth={2} dot={false} isAnimationActive={false} connectNulls={false} />
        </LineChart>
      </ResponsiveContainer>
      <Legend items={[{ label: 'P50', color: 'var(--c-protected)' }, { label: 'P95', color: 'var(--c-degraded)' }]} />
    </div>
  );
}

export function ConcurrencyChart({ points, height = 120 }: { points: TimelinePoint[]; height?: number }) {
  const data = points.map((p) => ({ t: p.t, inFlight: p.inFlightMax, phase: p.phase }));
  return (
    <div role="img" aria-label="Concurrent in-flight requests over time">
      <div className="chart-title">Active concurrent requests (peak per interval)</div>
      <ResponsiveContainer width="100%" height={height}>
        <LineChart data={data} margin={{ top: 4, right: 8, bottom: 0, left: -12 }}>
          <CartesianGrid stroke={GRID} strokeDasharray="3 3" />
          <XAxis dataKey="t" type="number" domain={['dataMin', 'dataMax']} tick={AXIS} tickFormatter={(v: number) => `${v.toFixed(0)}s`} />
          <YAxis tick={AXIS} allowDecimals={false} />
          <Tooltip contentStyle={tipStyle} formatter={(v: unknown) => [String(v), 'in flight']} labelFormatter={(t: unknown) => `t = ${Number(t).toFixed(1)} s`} />
          <Bands points={data} />
          <Line type="stepAfter" dataKey="inFlight" stroke="var(--text-2)" strokeWidth={2} dot={false} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

export function PhaseLegend() {
  return <Legend items={[{ label: 'baseline', color: 'var(--c-success)' }, { label: 'fault', color: 'var(--c-failed)' }, { label: 'recovery', color: 'var(--c-degraded)' }]} />;
}

export function OutcomeLegend() {
  return <Legend items={(Object.keys(OUTCOME_COLORS) as Array<keyof typeof OUTCOME_COLORS>).map((k) => ({ label: OUTCOME_LABELS[k], color: OUTCOME_COLORS[k] }))} />;
}

// ---------------------------------------------------------------- comparison charts

export function GroupedBars({ data, unit, height = 220, labels }: { data: Array<{ name: string; unprotected: number | null; protected: number | null }>; unit: string; height?: number; labels: { unprotected: string; protected: string } }) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -8 }}>
        <CartesianGrid stroke={GRID} strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="name" tick={AXIS} interval={0} />
        <YAxis tick={AXIS} unit={unit === '%' ? '%' : ''} />
        <Tooltip contentStyle={tipStyle} formatter={(v: unknown) => (v === null || v === undefined ? 'n/a' : `${Number(v).toFixed(unit === '%' ? 1 : 0)} ${unit === '%' ? '%' : unit}`)} />
        <RLegend wrapperStyle={{ fontSize: 12 }} />
        <Bar dataKey="unprotected" name={labels.unprotected} fill="var(--c-unprotected)" isAnimationActive={false} radius={[3, 3, 0, 0]} />
        <Bar dataKey="protected" name={labels.protected} fill="var(--c-protected)" isAnimationActive={false} radius={[3, 3, 0, 0]} />
      </BarChart>
    </ResponsiveContainer>
  );
}

export function OutcomeShareBars({ rows }: { rows: Array<{ name: string } & Record<keyof typeof OUTCOME_COLORS, number>> }) {
  return (
    <ResponsiveContainer width="100%" height={Math.max(150, rows.length * 70)}>
      <BarChart data={rows} layout="vertical" stackOffset="expand" margin={{ top: 4, right: 12, bottom: 0, left: 8 }}>
        <CartesianGrid stroke={GRID} strokeDasharray="3 3" horizontal={false} />
        <XAxis type="number" tick={AXIS} tickFormatter={(v: number) => `${Math.round(v * 100)}%`} />
        <YAxis type="category" dataKey="name" tick={AXIS} width={110} />
        <Tooltip contentStyle={tipStyle} formatter={(v: unknown, k: unknown) => [`${String(v)} requests`, OUTCOME_LABELS[k as keyof typeof OUTCOME_LABELS] ?? String(k)]} />
        {(Object.keys(OUTCOME_COLORS) as Array<keyof typeof OUTCOME_COLORS>).map((k) => (
          <Bar key={k} dataKey={k} stackId="a" fill={OUTCOME_COLORS[k]} isAnimationActive={false} />
        ))}
      </BarChart>
    </ResponsiveContainer>
  );
}

export function OverlayTimeline({ series, height = 220 }: { series: Array<{ key: string; label: string; color: string; points: TimelinePoint[] }>; height?: number }) {
  const times = series[0]?.points ?? [];
  const data = times.map((p, i) => {
    const row: Record<string, number | string | null> = { t: p.t, phase: p.phase };
    for (const s of series) {
      const q = s.points[i];
      row[s.key] = q && q.total > 0 ? (q.success / q.total) * 100 : null;
    }
    return row;
  });
  return (
    <div role="img" aria-label="Strict success rate over time for both configurations">
      <ResponsiveContainer width="100%" height={height}>
        <LineChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -8 }}>
          <CartesianGrid stroke={GRID} strokeDasharray="3 3" />
          <XAxis dataKey="t" type="number" domain={['dataMin', 'dataMax']} tick={AXIS} tickFormatter={(v: number) => `${v.toFixed(0)}s`} />
          <YAxis tick={AXIS} domain={[0, 100]} unit="%" />
          <Tooltip contentStyle={tipStyle} formatter={(v: unknown) => (v === null || v === undefined ? 'no requests' : `${Number(v).toFixed(0)}%`)} labelFormatter={(t: unknown) => `t = ${Number(t).toFixed(1)} s`} />
          <Bands points={data as Array<{ t: number; phase: Phase }>} />
          {series.map((s) => (
            <Line key={s.key} type="monotone" dataKey={s.key} name={s.label} stroke={s.color} strokeWidth={2} dot={false} isAnimationActive={false} connectNulls={false} />
          ))}
          <RLegend wrapperStyle={{ fontSize: 12 }} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
