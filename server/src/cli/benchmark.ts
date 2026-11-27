/**
 * Headless benchmark runner. Starts the real control plane (real child-process services), runs each
 * scenario as a paired unprotected-vs-protected experiment, prints a summary and writes the full results.
 *
 *   npm run bench -- --scenarios all --repeats 3 --out ../benchmarks/results
 *   npm run bench -- --scenarios payment-outage,traffic-surge --quick
 *
 * Nothing here is simulated: results are whatever the measured HTTP requests produced.
 */
import fs from 'node:fs';
import path from 'node:path';
import { startControlPlane } from '../server.js';
import { SCENARIOS } from '../shared/scenarios.js';
import type { ExperimentResult, ScenarioId } from '../shared/types.js';

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

const pct = (v: number | null | undefined) => (v === null || v === undefined ? '  n/a' : `${(v * 100).toFixed(0).padStart(4)}%`);
const num = (v: number | null | undefined, d = 0) => (v === null || v === undefined ? '  n/a' : v.toFixed(d).padStart(6));

function table(e: ExperimentResult): string {
  const c = e.comparison;
  if (!c) return '(no comparison)';
  const rows = ['fault.successRate', 'fault.availability', 'fault.errorRate', 'fault.rejectionRate', 'fault.goodput', 'fault.p50', 'fault.p95', 'fault.p99', 'fault.catalogSuccess', 'fault.orderSuccess', 'recovery', 'run.retries', 'run.amplification'];
  const lines = [`${'metric'.padEnd(52)} ${'unprotected'.padStart(12)} ${'protected'.padStart(12)}  verdict`];
  for (const key of rows) {
    const m = c.metrics.find((x) => x.key === key)!;
    const f = (v: number | null) => (m.unit === '%' ? pct(v) : num(v, m.unit === 'x' ? 2 : m.unit === 's' ? 1 : m.unit === 'req/s' ? 1 : 0));
    lines.push(`${m.label.padEnd(52).slice(0, 52)} ${f(m.unprotected.median).padStart(12)} ${f(m.protected.median).padStart(12)}  ${m.verdict}`);
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const ids = (arg('scenarios', 'all') === 'all' ? SCENARIOS.map((s) => s.id) : (arg('scenarios')!.split(',') as ScenarioId[])) as ScenarioId[];
  const repeats = Number(arg('repeats', '3'));
  const quick = flag('quick');
  const out = arg('out');
  const seed = Number(arg('seed', '1337'));
  const profile = arg('profile', 'local')!;

  const s = await startControlPlane({ PORT: '0', HOST: '127.0.0.1', LAB_PROFILE: profile, STATIC_DIR: '' });
  const results: ExperimentResult[] = [];
  try {
    for (const id of ids) {
      const params = { seed, ...(quick ? { baselineSec: 3, faultSec: 5, recoverySec: 4 } : {}) };
      const t0 = Date.now();
      console.log(`\n=== ${id}: compare x${quick ? 1 : repeats} (seed ${seed}) ===`);
      const r = s.orchestrator.start({ scenarioId: id, mode: 'compare', params, repeats: quick ? 1 : repeats });
      if (!r.ok) throw new Error(r.errors.join('; '));
      await s.orchestrator.wait(r.id);
      const e = s.orchestrator.store.get(r.id)!;
      results.push(e);
      console.log(`status=${e.status} runs=${e.runs.length} in ${((Date.now() - t0) / 1000).toFixed(0)}s${e.error ? ' error=' + e.error : ''}`);
      console.log(table(e));
      for (const c of e.comparison?.caveats ?? []) console.log(`  caveat: ${c}`);
      if (out && e.status === 'completed') {
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, `${id}.json`), JSON.stringify(e, null, 1));
      }
    }
  } finally {
    await s.shutdown();
  }
  if (out) {
    const index = results.filter((e) => e.status === 'completed').map((e) => ({
      id: e.id, scenarioId: e.scenarioId, scenarioTitle: e.scenarioTitle, file: `${e.scenarioId}.json`, createdAt: e.createdAt,
      repeats: e.repeats, seed: e.params.seed, headline: e.comparison?.conclusions[0] ?? null,
    }));
    // merge with an existing index so re-running a single scenario keeps the others
    const indexPath = path.join(out, 'index.json');
    let previous: Array<{ scenarioId: string }> = [];
    try {
      previous = (JSON.parse(fs.readFileSync(indexPath, 'utf8')) as { scenarios: Array<{ scenarioId: string }> }).scenarios;
    } catch {
      /* first run */
    }
    const merged = [...previous.filter((p) => !index.some((n) => n.scenarioId === p.scenarioId)), ...index];
    merged.sort((a, b) => SCENARIOS.findIndex((s) => s.id === a.scenarioId) - SCENARIOS.findIndex((s) => s.id === b.scenarioId));
    fs.writeFileSync(indexPath, JSON.stringify({ generatedAt: new Date().toISOString(), environment: results[0]?.environment, scenarios: merged }, null, 1));
    console.log(`\nwrote ${index.length} result files to ${path.resolve(out)}`);
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
