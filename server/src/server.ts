import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import type { Server } from 'node:http';
import { createApp, type StreamStats } from './control/api.js';
import { loadSettings } from './control/config.js';
import { collectEnvironment, Orchestrator } from './control/orchestrator.js';
import { ProcessServiceManager, RemoteServiceManager, type ServiceManager } from './control/serviceManager.js';

export interface RunningServer {
  server: Server;
  port: number;
  orchestrator: Orchestrator;
  manager: ServiceManager;
  shutdown: () => Promise<void>;
  streamStats: () => StreamStats;
}

/** Start the control plane (HTTP API + static UI + service manager). Used by main(), tests and the benchmark CLI. */
export async function startControlPlane(overrides: NodeJS.ProcessEnv = {}): Promise<RunningServer> {
  const settings = loadSettings({ ...process.env, ...overrides });
  if (!settings.staticDir) {
    const guess = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
    if (fs.existsSync(path.join(guess, 'index.html'))) settings.staticDir = guess;
  }

  // The HTTP server must be listening before services start so they can register.
  let manager: ServiceManager;
  const placeholder = { current: null as null | ReturnType<typeof createApp> };
  const { default: http } = await import('node:http');
  const server = http.createServer((req, res) => {
    if (placeholder.current) placeholder.current.app(req, res);
    else {
      res.statusCode = 503;
      res.end('starting');
    }
  });
  await new Promise<void>((resolve) => server.listen(settings.port, settings.host, resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : settings.port;

  if (settings.mode === 'remote' && settings.remoteUrls) {
    manager = new RemoteServiceManager(settings.token, settings.remoteUrls);
  } else {
    manager = new ProcessServiceManager({
      token: settings.token,
      controlUrl: `http://127.0.0.1:${port}`,
      childHeapMb: settings.childHeapMb,
      poolScale: settings.profile.loadScale,
    });
  }
  const orchestrator = new Orchestrator(manager, settings.profile, collectEnvironment(settings.profile, settings.mode));
  const built = createApp(settings, orchestrator);
  placeholder.current = built;

  await manager.start();

  let closing: Promise<void> | null = null;
  const shutdown = () =>
    (closing ??= (async () => {
      orchestrator.cancel(orchestrator.activeId ?? '');
      await Promise.race([orchestrator.wait(), new Promise((r) => setTimeout(r, 4000))]);
      built.closeStreams();
      await manager.stop();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    })());
  return { server, port, orchestrator, manager, shutdown, streamStats: built.streamStats };
}

async function main(): Promise<void> {
  const s = await startControlPlane();
  console.log(`[control] ResilienceLab listening on port ${s.port} (profile=${loadSettings().profile.name}, mode=${s.manager.mode})`);
  const stop = (sig: string) => {
    console.log(`[control] ${sig} received, shutting down`);
    void s.shutdown().then(() => process.exit(0));
    setTimeout(() => process.exit(1), 8000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
