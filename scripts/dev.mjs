// Starts the backend (tsx watch, port 8080) and the Vite dev server (port 5173, proxies /api) together.
import { spawn } from 'node:child_process';

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const procs = [
  spawn(npm, ['run', 'dev', '-w', 'server'], { stdio: 'inherit', env: { ...process.env, PORT: '8080', HOST: '127.0.0.1' }, shell: process.platform === 'win32' }),
  spawn(npm, ['run', 'dev', '-w', 'web'], { stdio: 'inherit', shell: process.platform === 'win32' }),
];
const stop = () => procs.forEach((p) => p.kill());
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
procs.forEach((p) => p.on('exit', (code) => { if (code) { stop(); process.exit(code); } }));
console.log('\nResilienceLab dev: UI http://localhost:5173  API http://localhost:8080\n');
