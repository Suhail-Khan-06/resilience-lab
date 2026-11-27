import type { ReactNode } from 'react';
import type { Phase } from '@shared/types';

export function Card({ title, actions, children, bodyClass = 'card-b' }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; bodyClass?: string }) {
  return (
    <section className="card">
      {title !== undefined && (
        <div className="card-h">
          <h2>{title}</h2>
          <div className="row">{actions}</div>
        </div>
      )}
      <div className={bodyClass}>{children}</div>
    </section>
  );
}

export function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="stat">
      <span className="v">{value}</span>
      <span className="k">{label}</span>
      {sub && <span className="k">{sub}</span>}
    </div>
  );
}

export function PhaseChip({ phase }: { phase: Phase | null }) {
  if (!phase) return null;
  return <span className={`phase-chip phase-${phase}`}>{phase}</span>;
}

export function Banner({ kind = 'info', children }: { kind?: 'info' | 'warn' | 'bad' | 'static'; children: ReactNode }) {
  return (
    <div className={`banner ${kind === 'info' ? '' : kind}`} role={kind === 'bad' ? 'alert' : 'status'}>
      {children}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="stack" aria-busy="true" aria-label="Loading">
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="skeleton" style={{ width: `${90 - i * 15}%` }} />
      ))}
    </div>
  );
}

export function NumberField(props: { id: string; label: string; value: number; onChange: (v: number) => void; min?: number; max?: number; step?: number; hint?: string; disabled?: boolean }) {
  const { id, label, value, onChange, min, max, step, hint, disabled } = props;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} type="number" value={Number.isFinite(value) ? value : ''} min={min} max={max} step={step ?? 1} disabled={disabled} onChange={(e) => onChange(e.target.value === '' ? NaN : Number(e.target.value))} />
      {(hint || min !== undefined) && (
        <span className="hint">
          {hint}
          {min !== undefined && max !== undefined ? ` (${min}-${max})` : ''}
        </span>
      )}
    </div>
  );
}

export function Toggle({ id, label, checked, onChange, disabled }: { id: string; label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <label className="toggle" htmlFor={id}>
      <input id={id} type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

export function Legend({ items }: { items: Array<{ label: string; color: string }> }) {
  return (
    <div className="legend">
      {items.map((i) => (
        <span key={i.label}>
          <i style={{ background: i.color }} />
          {i.label}
        </span>
      ))}
    </div>
  );
}
