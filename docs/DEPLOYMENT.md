# Deployment

Three shapes, all zero-cost. No paid API, database, GPU or credit-card-dependent service is required.

## 1. Local, distributed (Docker Compose)

Each bundled service runs in its own container on a private `internal` network; only the control plane publishes port 8080.

```bash
cp .env.example .env          # then set LAB_INTERNAL_TOKEN to a long random value
docker compose up --build      # UI and API at http://localhost:8080
```

Windows: `scripts\windows\run-docker.cmd` (creates `.env` with a random token, then runs compose). Compose mode uses `SERVICE_MODE=remote`: the control plane reaches the services by URL, "crash" calls the service's admin `/crash` (process exits), Docker's `restart: always` brings it back, and a crash marker in a per-container volume delays boot for the requested downtime.

`docker compose config` validates the file; the CI `containers` job builds the image, starts the stack and runs a short experiment. The authoring sandbox had no Docker daemon, so the Compose run itself was not executed there (see `VERIFICATION_REPORT.md`).

## 2. Local, single process (no Docker)

```bash
npm ci && npm run build && npm start     # http://localhost:8080, services are child processes
npm run dev                               # hot-reload UI on :5173, API on :8080
```

Windows: `scripts\windows\setup.cmd` then `scripts\windows\start.cmd`.

## 3. Public free hosting (Render)

`render.yaml` defines one free web service. Steps:

1. Push the repo to GitHub (it is already there).
2. In Render: **New > Blueprint**, select the repository. Render reads `render.yaml`.
3. Deploy. Build: `npm ci --include=dev --no-audit --no-fund && npm run build`. Start: `node --max-old-space-size=256 server/dist/server.js`. Health check: `/healthz`. Render injects `PORT`; the server reads it.
4. Open the service URL. The first request after idle takes up to about a minute (cold start).

Configuration of the public shape: `LAB_PROFILE=public` (scaled rates and capacities, one experiment at a time, 15 s max phase, 36 s max run, 80 req/s cap, 1 trial, 6 experiment starts per client per minute, RSS guard at 360 MB, 20 SSE clients max). The four services run as child processes on loopback with a 64 MB heap cap each; the control plane serves the built UI and the API from the same port. SIGTERM triggers a graceful shutdown: cancel the running experiment, stop streams, `SIGTERM` then `SIGKILL` the children, close the server.

### Free-tier facts (verified through web search on the day of writing)
Render's own docs host was not reachable from the authoring sandbox, so these come from search results quoting Render's documentation ([render.com/docs/free](https://render.com/docs/free)). Re-check before relying on them:
- Free web services: **512 MB RAM, 0.1 CPU**.
- **Spin-down after 15 minutes** without inbound traffic; waking takes **up to about a minute**.
- **750 free instance hours per workspace per month**; spun-down services do not consume hours.
- **Ephemeral filesystem**: local files are lost on redeploy, restart or spin-down. This project keeps history in memory only, so it is also lost.
- Render may restart a free service at any time.

Consequences: expect cold starts; results from the public instance are dominated by the tiny CPU share and must not be compared with local numbers; experiments are deliberately scaled down and bounded so the public deployment cannot be used as a load-testing service.

## 4. Static fallback (GitHub Pages)

`npm run build:static` builds `web/dist-static` with relative asset paths and the recorded results from `benchmarks/results` (copied to `recorded/`). The workflow `.github/workflows/pages.yml` publishes it on pushes to `main`. In the repository settings choose **Pages > Source: GitHub Actions**. The static app displays a permanent banner that it is **not live infrastructure**; "Run" replays a recorded timeline at 4x speed and sends no traffic.

## Environment variables

| Variable | Used by | Purpose |
|---|---|---|
| `PORT` | control plane | HTTP port (Render injects it). Default 8080 |
| `HOST` | control plane, services | Bind address (`0.0.0.0` public/container, `127.0.0.1` local) |
| `LAB_PROFILE` | control plane | `local` (default) or `public` limit profile |
| `SERVICE_MODE` | control plane | `process` (default) or `remote` (Compose) |
| `LAB_INTERNAL_TOKEN` | all | Admin API secret; random per boot in process mode, required in remote mode |
| `STATIC_DIR` | control plane | Override the built UI directory |
| `SERVICE`, `CONTROL_URL`, `CATALOG_URL`, `ORDER_URL`, `PAYMENT_URL`, `GATEWAY_URL`, `SERVICE_PUBLIC_URL`, `CRASH_MARKER_FILE`, `POOL_SCALE` | services | Set by the process manager or `docker-compose.yml` |

No secret is ever returned by the API; `/healthz` exposes only version, profile, mode, uptime and RSS.
