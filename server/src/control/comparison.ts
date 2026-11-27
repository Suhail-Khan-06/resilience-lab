import type { Comparison, ExperimentResult, MetricComparison, MetricSummary, Phase, RunResult } from '../shared/types.js';

interface MetricSpec {
  key: string;
  label: string;
  unit: '%' | 'ms' | 'req/s' | 's' | 'count' | 'x';
  phase: Phase | 'overall' | 'run';
  higherIsBetter: boolean | null;
  /** "similar" tolerance: absolute difference below `abs` (in stored units), or relative below `rel`. */
  abs: number;
  rel: number;
  get: (r: RunResult) => number | null;
  /** A null value means "never happened" (recovery): treat as the worst possible value instead of dropping it. */
  nullIsWorst?: boolean;
}

const fault = (r: RunResult) => r.phases.fault;

const SPECS: MetricSpec[] = [
  { key: 'fault.successRate', label: 'Success rate, strict (fault phase)', unit: '%', phase: 'fault', higherIsBetter: true, abs: 0.02, rel: 0, get: (r) => fault(r).successRate },
  { key: 'fault.availability', label: 'Availability incl. degraded (fault phase)', unit: '%', phase: 'fault', higherIsBetter: true, abs: 0.02, rel: 0, get: (r) => fault(r).availability },
  { key: 'fault.errorRate', label: 'Error rate (fault phase)', unit: '%', phase: 'fault', higherIsBetter: false, abs: 0.02, rel: 0, get: (r) => fault(r).errorRate },
  { key: 'fault.timeoutRate', label: 'Timeout rate (fault phase)', unit: '%', phase: 'fault', higherIsBetter: false, abs: 0.02, rel: 0, get: (r) => fault(r).timeoutRate },
  { key: 'fault.rejectionRate', label: 'Rejection rate: shed by limiter/breaker/bulkhead (fault phase)', unit: '%', phase: 'fault', higherIsBetter: null, abs: 0.02, rel: 0, get: (r) => fault(r).rejectionRate },
  { key: 'fault.goodput', label: 'Goodput, successful req/s (fault phase)', unit: 'req/s', phase: 'fault', higherIsBetter: true, abs: 1, rel: 0.05, get: (r) => fault(r).goodputRps },
  { key: 'fault.p50', label: 'P50 latency of successes (fault phase)', unit: 'ms', phase: 'fault', higherIsBetter: false, abs: 5, rel: 0.1, get: (r) => fault(r).latency.success.p50 },
  { key: 'fault.p95', label: 'P95 latency of successes (fault phase)', unit: 'ms', phase: 'fault', higherIsBetter: false, abs: 5, rel: 0.1, get: (r) => fault(r).latency.success.p95 },
  { key: 'fault.p99', label: 'P99 latency of successes (fault phase)', unit: 'ms', phase: 'fault', higherIsBetter: false, abs: 5, rel: 0.1, get: (r) => fault(r).latency.success.p99 },
  { key: 'fault.failP95', label: 'P95 latency of failures (fault phase)', unit: 'ms', phase: 'fault', higherIsBetter: null, abs: 5, rel: 0.1, get: (r) => fault(r).latency.failure.p95 },
  { key: 'fault.catalogSuccess', label: 'Catalog reads: success rate (fault phase)', unit: '%', phase: 'fault', higherIsBetter: true, abs: 0.02, rel: 0, get: (r) => r.faultByKind.catalog.successRate },
  { key: 'fault.orderSuccess', label: 'Orders: success rate (fault phase)', unit: '%', phase: 'fault', higherIsBetter: true, abs: 0.02, rel: 0, get: (r) => r.faultByKind.order.successRate },
  { key: 'fault.orderAvailability', label: 'Orders: availability incl. degraded (fault phase)', unit: '%', phase: 'fault', higherIsBetter: true, abs: 0.02, rel: 0, get: (r) => r.faultByKind.order.availability },
  { key: 'recovery', label: 'Recovery time', unit: 's', phase: 'run', higherIsBetter: false, abs: 0.5, rel: 0, get: (r) => r.recoveryTimeSec, nullIsWorst: true },
  { key: 'overall.successRate', label: 'Success rate, strict (whole run)', unit: '%', phase: 'overall', higherIsBetter: true, abs: 0.02, rel: 0, get: (r) => r.overall.successRate },
  { key: 'run.retries', label: 'Retry attempts', unit: 'count', phase: 'run', higherIsBetter: null, abs: 5, rel: 0.1, get: (r) => r.retryAttempts },
  { key: 'run.amplification', label: 'Payment amplification (payment requests / order requests)', unit: 'x', phase: 'run', higherIsBetter: false, abs: 0.1, rel: 0.05, get: (r) => r.paymentAmplification },
  { key: 'run.breakerTransitions', label: 'Circuit breaker transitions', unit: 'count', phase: 'run', higherIsBetter: null, abs: 1, rel: 0, get: (r) => r.breakerTransitions.length },
  { key: 'run.peakConcurrency', label: 'Peak client concurrency', unit: 'count', phase: 'run', higherIsBetter: false, abs: 2, rel: 0.1, get: (r) => r.peakConcurrency },
];

function summarize(values: Array<number | null>, nullIsWorst = false): MetricSummary {
  const mapped = nullIsWorst ? values.map((v) => (v === null ? Infinity : v)) : values;
  const nums = mapped.filter((v): v is number => v !== null).sort((a, b) => a - b);
  if (nums.length === 0) return { median: null, min: null, max: null, values };
  const mid = Math.floor(nums.length / 2);
  const median = nums.length % 2 ? nums[mid]! : (nums[mid - 1]! + nums[mid]!) / 2;
  const finite = (v: number) => (Number.isFinite(v) ? v : null);
  return { median: finite(median), neverRecovered: nullIsWorst && !Number.isFinite(median), min: finite(nums[0]!), max: finite(nums[nums.length - 1]!), values };
}

function verdictFor(spec: MetricSpec, a: MetricSummary, b: MetricSummary): MetricComparison['verdict'] {
  if (spec.higherIsBetter === null) return 'n/a';
  if (spec.nullIsWorst && (a.neverRecovered || b.neverRecovered)) {
    if (a.neverRecovered && b.neverRecovered) return 'similar';
    return (b.neverRecovered ? false : true) === !spec.higherIsBetter ? 'better' : 'worse';
  }
  if (a.median === null || b.median === null) return 'n/a';
  const diff = b.median - a.median;
  const absDiff = Math.abs(diff);
  const scale = Math.max(Math.abs(a.median), Math.abs(b.median));
  if (absDiff <= spec.abs || (spec.rel > 0 && absDiff <= spec.rel * scale)) return 'similar';
  // with repeated trials, overlapping min-max ranges mean the difference is not established
  if (a.min !== null && a.max !== null && b.min !== null && b.max !== null && a.values.length > 1 && b.values.length > 1) {
    if (a.min <= b.max && b.min <= a.max) return 'inconclusive';
  }
  return (diff > 0) === spec.higherIsBetter ? 'better' : 'worse';
}

const pct = (v: number | null, d = 0) => (v === null ? 'n/a' : `${(v * 100).toFixed(d)}%`);
const ms = (v: number | null) => (v === null ? 'n/a' : `${v.toFixed(0)} ms`);

export function buildComparison(exp: Pick<ExperimentResult, 'runs'> & { labels: { unprotected: string; protected: string } }): Comparison | null {
  const done = exp.runs.filter((r) => r.status === 'completed');
  const a = done.filter((r) => r.label === 'unprotected');
  const b = done.filter((r) => r.label === 'protected');
  if (!a.length || !b.length) return null;
  const trials = Math.min(a.length, b.length);

  const metrics: MetricComparison[] = SPECS.map((spec) => {
    const ua = summarize(a.map(spec.get), spec.nullIsWorst);
    const pb = summarize(b.map(spec.get), spec.nullIsWorst);
    const deltaAbs = ua.median !== null && pb.median !== null ? pb.median - ua.median : null;
    const deltaPct = deltaAbs !== null && ua.median !== null && ua.median !== 0 ? deltaAbs / Math.abs(ua.median) : null;
    return { key: spec.key, label: spec.label, unit: spec.unit, phase: spec.phase, higherIsBetter: spec.higherIsBetter, unprotected: ua, protected: pb, deltaAbs, deltaPct, verdict: verdictFor(spec, ua, pb) };
  });
  const m = (key: string) => metrics.find((x) => x.key === key)!;
  const L = exp.labels;

  const conclusions: string[] = [];
  const tradeoffs: string[] = [];
  const caveats: string[] = [];

  const sr = m('fault.successRate');
  conclusions.push(
    `Strict success rate during the fault phase: ${pct(sr.unprotected.median)} (${L.unprotected}) vs ${pct(sr.protected.median)} (${L.protected}) - verdict: ${sr.verdict}.`,
  );
  const av = m('fault.availability');
  const pAvail = av.protected.median;
  const pSucc = sr.protected.median;
  if (pAvail !== null && pSucc !== null && pAvail - pSucc >= 0.02) {
    conclusions.push(
      `${L.protected} reached ${pct(pAvail)} availability only by counting ${pct(pAvail - pSucc)} of requests that were served by a fallback (stale cache or deferred payment). Those are degraded responses, not full successes.`,
    );
    tradeoffs.push('Fallbacks keep the user-visible service up but serve stale prices/catalog data and defer payment, which requires later reconciliation. Degraded responses are reported separately and never counted as successes.');
  }
  const cat = m('fault.catalogSuccess');
  const ord = m('fault.orderSuccess');
  if (cat.unprotected.median !== null && cat.protected.median !== null && ord.unprotected.median !== null) {
    conclusions.push(
      `By request type (fault phase, strict success): catalog reads ${pct(cat.unprotected.median)} -> ${pct(cat.protected.median)}, orders ${pct(ord.unprotected.median)} -> ${pct(ord.protected.median)} (${L.unprotected} -> ${L.protected}).`,
    );
  }
  const p95 = m('fault.p95');
  if (p95.unprotected.median !== null && p95.protected.median !== null) {
    conclusions.push(
      `P95 latency of successful requests in the fault phase: ${ms(p95.unprotected.median)} vs ${ms(p95.protected.median)} (${p95.verdict}). Fast failures and rejections are excluded from this number.`,
    );
  } else if (p95.protected.median === null || p95.unprotected.median === null) {
    conclusions.push('At least one configuration had no successful requests in the fault phase, so success latency is not comparable.');
  }
  const rej = m('fault.rejectionRate');
  if ((rej.protected.median ?? 0) > 0.005 || (rej.unprotected.median ?? 0) > 0.005) {
    conclusions.push(`Deliberate load shedding (rate limiter, breaker, bulkhead) in the fault phase: ${pct(rej.unprotected.median, 1)} (${L.unprotected}) vs ${pct(rej.protected.median, 1)} (${L.protected}). Shed requests are not counted as successes.`);
    tradeoffs.push('Load shedding protects latency and capacity for admitted requests at the price of turning some requests away immediately.');
  }
  const good = m('fault.goodput');
  if (good.verdict === 'worse') {
    conclusions.push(`Unexpected: ${L.protected} delivered LOWER goodput than ${L.unprotected} in the fault phase (${good.protected.median?.toFixed(1)} vs ${good.unprotected.median?.toFixed(1)} successful req/s).`);
  } else if (good.verdict === 'similar') {
    conclusions.push(`Goodput in the fault phase was similar (${good.unprotected.median?.toFixed(1)} vs ${good.protected.median?.toFixed(1)} successful req/s): protection did not increase useful throughput in this scenario.`);
  }
  const rec = m('recovery');
  if (rec.unprotected.median !== null || rec.protected.median !== null || rec.unprotected.neverRecovered || rec.protected.neverRecovered) {
    const recText = (m: typeof rec.unprotected) => (m.neverRecovered ? 'never recovered in most trials' : m.median === null ? 'n/a' : `${m.median.toFixed(1)} s`);
    conclusions.push(`Recovery time after the fault ended (0 = already recovered when the fault ended): ${recText(rec.unprotected)} (${L.unprotected}) vs ${recText(rec.protected)} (${L.protected}).`);
    if (rec.verdict === 'worse') tradeoffs.push('Protected recovery was slower: an open circuit breaker keeps rejecting until its open window elapses and half-open probes succeed, even after the dependency is healthy again.');
  }
  const amp = m('run.amplification');
  if (amp.unprotected.median !== null && amp.protected.median !== null) {
    conclusions.push(`Downstream amplification (payment requests per client order request): ${amp.unprotected.median.toFixed(2)}x vs ${amp.protected.median.toFixed(2)}x.`);
  }
  const ret = m('run.retries');
  if ((ret.unprotected.median ?? 0) > 0 || (ret.protected.median ?? 0) > 0) {
    tradeoffs.push(`Retries issued: ${ret.unprotected.median?.toFixed(0)} (${L.unprotected}) vs ${ret.protected.median?.toFixed(0)} (${L.protected}). Retries trade extra downstream load for a higher chance of success; backoff, jitter and budgets bound that cost.`);
  }

  for (const x of metrics) {
    if (x.higherIsBetter !== null && x.verdict === 'worse') tradeoffs.push(`${L.protected} was worse on "${x.label}" (${x.unprotected.median?.toFixed(2)} -> ${x.protected.median?.toFixed(2)} ${x.unit === '%' ? '(fraction)' : x.unit}).`);
  }

  caveats.push(trials === 1 ? 'Single trial per configuration: there is no variance estimate, so small differences may be noise. Use repeats >= 3 for medians and ranges.' : `${trials} trials per configuration; table shows medians, with min-max ranges. Where the medians differ but the min-max ranges overlap, the verdict is "inconclusive".`);
  const dropped = done.reduce((n, r) => n + r.clientDropped, 0);
  if (dropped > 0) caveats.push(`The load generator dropped ${dropped} request(s) because its own in-flight cap was reached; these are excluded from totals.`);
  const smallSample = done.some((r) => r.phases.fault.total < 100);
  if (smallSample) caveats.push('Fewer than 100 requests were measured in the fault phase of at least one run; percentiles from small samples are unstable.');
  caveats.push('Everything runs on one host over loopback with a shared CPU: absolute latencies are not representative of a real network. Compare configurations to each other, not to production numbers.');

  return { labels: L, trials, metrics, conclusions, tradeoffs: [...new Set(tradeoffs)], caveats };
}
