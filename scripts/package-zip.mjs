// Reproducible source ZIP of the COMMITTED tree: excludes node_modules, build output, caches, secrets (.env) and anything git-ignored.
// Usage: npm run package [-- <file.zip>]   -> resilience-lab-source.zip by default   (commit your changes first; uncommitted files are not included)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const out = process.argv[2] ?? 'resilience-lab-source.zip';
if (fs.existsSync(out)) fs.rmSync(out);
execFileSync('git', ['archive', '--format=zip', '--prefix=resilience-lab/', `--output=${out}`, 'HEAD'], { stdio: 'inherit' });
console.log(`wrote ${out} (${(fs.statSync(out).size / 1024).toFixed(0)} KB) from git HEAD ${execFileSync('git', ['rev-parse', '--short', 'HEAD']).toString().trim()}`);
