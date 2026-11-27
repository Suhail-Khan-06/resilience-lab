import type { ExperimentResult, RunResult } from '../shared/types.js';

export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(4)) : String(v);
  // neutralise spreadsheet formula injection for any text cell
  if (typeof v === 'string' && /^[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const row = (cells: unknown[]) => cells.map(csvCell).join(',');

function phaseRows(exp: ExperimentResult, r: RunResult): string[] {
  const out: string[] = [];
  for (const phase of ['baseline', 'fault', 'recovery'] as const) {
    const w = r.phases[phase];
    out.push(
      row([
        exp.id, exp.scenarioId, r.label, r.repeatIndex, phase, w.durationSec, w.total, w.counts.success, w.counts.degraded, w.counts.failed, w.counts.timeout, w.counts.rate_limited, w.counts.rejected,
        w.rps, w.goodputRps, w.successRate, w.availability, w.errorRate, w.timeoutRate, w.rejectionRate,
        w.latency.success.p50, w.latency.success.p95, w.latency.success.p99, w.latency.failure.p50, w.latency.failure.p95, w.latency.rejected.p50,
        r.recoveryTimeSec, r.retryAttempts, r.peakConcurrency, r.paymentAmplification, r.clientDropped,
      ]),
    );
  }
  return out;
}

/** CSV with two sections: per-phase summary rows, then the per-bucket timeline. */
export function toCsv(exp: ExperimentResult): string {
  const lines: string[] = [];
  lines.push('# ResilienceLab experiment report. Section 1: per-phase summary. Section 2: timeline (0.5 s buckets by request issue time).');
  lines.push(`# experiment=${exp.id} scenario=${exp.scenarioId} mode=${exp.mode} status=${exp.status} created=${exp.createdAt} seed=${exp.params.seed} node=${exp.environment.node} cpu=${exp.environment.cpuCount}x ${exp.environment.cpuModel.replace(/,/g, ' ')}`);
  lines.push(
    row([
      'experiment', 'scenario', 'config', 'repeat', 'phase', 'duration_s', 'total', 'success', 'degraded', 'failed', 'timeout', 'rate_limited', 'rejected',
      'rps', 'goodput_rps', 'success_rate', 'availability', 'error_rate', 'timeout_rate', 'rejection_rate',
      'success_p50_ms', 'success_p95_ms', 'success_p99_ms', 'failure_p50_ms', 'failure_p95_ms', 'rejected_p50_ms',
      'recovery_time_s', 'retry_attempts', 'peak_concurrency', 'payment_amplification', 'client_dropped',
    ]),
  );
  for (const r of exp.runs) lines.push(...phaseRows(exp, r));
  lines.push('');
  lines.push(row(['experiment', 'config', 'repeat', 't_s', 'phase', 'total', 'success', 'degraded', 'failed', 'timeout', 'rate_limited', 'rejected', 'rps', 'success_p50_ms', 'success_p95_ms', 'in_flight_max']));
  for (const r of exp.runs) {
    for (const p of r.timeline) {
      lines.push(row([exp.id, r.label, r.repeatIndex, p.t, p.phase, p.total, p.success, p.degraded, p.failed, p.timeout, p.rate_limited, p.rejected, p.rps, p.p50Success, p.p95Success, p.inFlightMax]));
    }
  }
  return lines.join('\n') + '\n';
}
