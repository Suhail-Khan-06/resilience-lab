// Copies the recorded benchmark results (source of truth: benchmarks/results) into the static build's public dir.
import fs from 'node:fs';
import path from 'node:path';

const src = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../benchmarks/results');
const dst = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../web/public-static/recorded');
if (!fs.existsSync(path.join(src, 'index.json'))) {
  console.error('benchmarks/results/index.json not found: run `npm run bench` first (see docs/BENCHMARK_METHODOLOGY.md).');
  process.exit(1);
}
fs.rmSync(dst, { recursive: true, force: true });
fs.mkdirSync(dst, { recursive: true });
let n = 0;
for (const f of fs.readdirSync(src)) if (f.endsWith('.json')) { fs.copyFileSync(path.join(src, f), path.join(dst, f)); n++; }
console.log(`synced ${n} recorded result files to web/public-static/recorded`);
