import type { ServiceHealth } from '@shared/types';
import { ms } from '../lib/format';

export function ServiceCard({ s, onRestart, busy }: { s: ServiceHealth; onRestart?: () => void; busy?: boolean }) {
  const faulted = s.fault && (s.fault.latencyMs > 0 || s.fault.errorRate > 0 || s.fault.timeoutRate > 0);
  const breakers = Object.entries(s.breakers ?? {});
  return (
    <div className="card" aria-label={`${s.name} service`}>
      <div className="card-b stack" style={{ gap: 8 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h3 style={{ textTransform: 'capitalize' }}>{s.name}</h3>
          <span className={`badge ${s.status === 'up' ? 'ok' : s.status === 'down' ? 'bad' : ''}`}>
            <span className={`dot ${s.status}`} /> {s.status}
          </span>
        </div>
        <div className="small muted mono">{s.url ?? 'not started'}</div>
        <div className="row small">
          <span>health probe: <b>{ms(s.latencyMs)}</b></span>
          <span>pid: <b className="mono">{s.pid ?? 'n/a'}</b></span>
          <span>restarts: <b>{s.restarts}</b></span>
        </div>
        <div className="row small">
          <span>in flight: <b>{s.inFlight ?? 'n/a'}</b></span>
          <span>queued: <b>{s.queueDepth ?? 'n/a'}</b></span>
        </div>
        <div className="row">
          {faulted ? <span className="badge warn">fault active</span> : s.status === 'up' ? <span className="badge ok">no faults</span> : null}
          {breakers.map(([target, state]) => (
            <span key={target} className={`badge ${state === 'open' ? 'bad' : state === 'half_open' ? 'warn' : 'ok'}`}>breaker {target}: {state.replace('_', '-')}</span>
          ))}
        </div>
        {onRestart && (
          <div>
            <button className="sm" onClick={onRestart} disabled={busy}>Restart process</button>
          </div>
        )}
      </div>
    </div>
  );
}
