# ResilienceLab

**A chaos-engineering and resilience-evaluation workbench for a small microservice system.** It injects *real* faults (HTTP errors, latency, hung requests, `SIGKILL` of a service process, traffic surges) into four independently running HTTP services, replays the same seeded workload with and without resilience mechanisms, and reports what the measurements show, including where protection does **not** help.

> Built with AI assistance (Claude Code) as a portfolio project. Every number below was produced by running the code in this repository; see [Verification](#testing-and-verification) and [`VERIFICATION_REPORT.md`](VERIFICATION_REPORT.md) for exactly what was and was not executed.

![Live experiment: unprotected (left) vs protected (right) during a payment outage](docs/screenshots/lab-live.png)

## Why

In a distributed system one slow or failing dependency can take everything down: slow calls hold worker threads, retries multiply load, queues grow, and unrelated endpoints starve. Resilience mechanisms (timeouts, retries with backoff, circuit breakers, bulkheads, rate limiting, graceful degradation) help, but each has a cost. This project makes those effects measurable and reproducible instead of anecdotal.

## Key features

- **Four real services** (gateway, catalog, order, payment) as separate OS processes (or containers) talking over HTTP, with explicit registration, health monitoring, bounded worker pools and real dependencies (a payment failure surfaces as an order failure, and a slow payment can starve catalog reads).
- **Fault injection engine:** seeded latency (+jitter), HTTP errors, hung requests, process crash/restart, overload. Authenticated admin API; faults are always cleared on completion, cancellation, timeout or failure.
- **Resilience algorithms implemented in this repository** (no resilience libraries): token bucket, circuit breaker (closed/open/half-open, sliding window), exponential backoff with full jitter, retry budget, retry eligibility (idempotent methods or idempotency keys only), bulkhead, request timeouts, stale-cache and deferred-payment fallbacks. See [`docs/ALGORITHMS.md`](docs/ALGORITHMS.md).
- **Idempotent payments:** retried POSTs never create a second charge (tested, including concurrent duplicates).
- **Honest metrics:** outcomes are `success`, `degraded`, `failed`, `timeout`, `rate_limited`, `rejected`. A fast rejection is never a success and never improves success latency. P50/P95/P99, goodput, error/timeout/rejection rates, recovery time, retries, amplification, peak concurrency, breaker transitions.
- **Six built-in scenarios** with baseline / fault / recovery phases; **protected vs unprotected paired runs**, repeated trials with medians and ranges; auto-generated, evidence-based conclusions including trade-offs.
- **Interactive workspace:** Overview, Experiment Lab (live charts and timeline), Service Topology (React Flow graph with health, faults, breaker states), Benchmark Comparison (downloadable JSON/CSV), in-app Documentation, one-click guided demo.
- **Bounded by design:** strict validation, no user-supplied URLs or commands, server-side limits (rate, concurrency, duration, requests, retries, timeouts, memory, one experiment at a time, per-client throttling) with a tight `public` profile for free hosting. On the public profile visitors are isolated: only the visitor who started an experiment (holder of its capability token) can cancel it, and global reset / manual restart are operator-only.

## Screenshots

| Overview | Topology while the payment breaker cycles |
|---|---|
| ![Overview](docs/screenshots/overview.png) | ![Topology](docs/screenshots/topology-breaker-open.png) |

![Comparison charts](docs/screenshots/comparison-charts.png)

## Architecture

```mermaid
flowchart LR
  subgraph CP[Control plane: one Node process]
    UI[React dashboard] --> API[REST + SSE API<br/>validation, limits]
    API --> ORCH[Experiment orchestrator]
    ORCH --> LG[Load generator<br/>open-loop, seeded]
    LG --> MET[Metrics, comparison, reports]
    ORCH --> SM[Service manager<br/>spawn, kill, restart, health]
  end
  subgraph SVC[Bundled services: separate processes or containers]
    GW[Gateway<br/>rate limit, bulkhead, breaker, stale cache] --> CAT[Catalog]
    GW --> ORD[Order<br/>idempotency, breaker, deferral]
    ORD --> CAT
    ORD --> PAY[Payment<br/>idempotent charge]
  end
  LG -- HTTP --> GW
  SM -. "admin API (token, loopback)" .-> SVC
```

Details: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/DESIGN_DECISIONS.md`](docs/DESIGN_DECISIONS.md).

## Quick start

Requires Node.js 20.11+ (22 recommended).

**Windows (PowerShell or cmd):**
```bat
scripts\windows\setup.cmd
scripts\windows\start.cmd
```
then open <http://localhost:8080>. Development with hot reload: `scripts\windows\dev.cmd` (UI on :5173).

**macOS / Linux:**
```bash
npm ci
npm run build
npm start            # http://localhost:8080
```

**Docker Compose (each service in its own container; requires Docker):**
```bash
cp .env.example .env     # set LAB_INTERNAL_TOKEN (Windows: scripts\windows\run-docker.cmd does this)
docker compose up --build
```

## Demonstration workflow

1. Open **Overview** and press **Run the guided demo** (about a minute). It runs the *payment outage* scenario twice, unprotected then protected, narrating each phase.
2. Open the **comparison**: read the generated conclusions, the latency/outcome charts, recovery analysis and the breaker transition table. Download the JSON/CSV report.
3. In the **Experiment Lab** pick another scenario, change the fault (latency, error rate, crash downtime), toggle individual mechanisms (breaker, retries, bulkhead, rate limiter, fallback) and compare again. Watch **Service Topology** during a run.

Script for presenting to someone else: [`docs/DEMO_SCRIPT.md`](docs/DEMO_SCRIPT.md).

## Benchmark results (measured, not illustrative)

Recorded with `npm run bench` on 4 x Intel Xeon @ 2.10 GHz, 16 GB, Node 22, Linux, process mode. 3 paired trials per scenario, seed 1337, phases 6/10/8 s; medians shown. Full tables with min-max ranges, generated conclusions and trade-offs: [`benchmarks/RESULTS.md`](benchmarks/RESULTS.md); raw reports: [`benchmarks/results/`](benchmarks/results).

| Scenario | What the data shows |
|---|---|
| Payment outage | Strict success is **the same** (63.7% vs 63.7%): protection did not make orders succeed. Availability rose from 63.7% to 100% only because orders were *deferred* (degraded), and payment saw 0.64 instead of 1.00 requests per order. |
| Catalog latency (+400 ms) | A 250 ms timeout turned slow successes into failures: strict success fell from 19.7% to 0%, while stale-cache fallbacks lifted availability from 19.7% to 83.6%. Unprotected P50 success latency was 1395 ms. (By construction: the 250 ms timeout is below the 300 ms minimum injected latency, so every call times out; the scenario measures what fast failure plus fallback buy.) Protection traded data freshness for availability. |
| Traffic surge (8x) | The token bucket cut P95 success latency from 1377 ms to 70 ms, but shed 36% of requests: strict success fell from 91.4% to 63.7% and goodput from 292 to 204 req/s. Latency improved; throughput of full successes did not. |
| Cascading timeouts | Slow payment starved catalog reads without isolation: catalog success **22% vs 100%** with timeouts, bulkheads and breaker; goodput 8.0 vs 35.8 req/s. |
| Service crash (payment `SIGKILL`) | Strict success equal (~71%); availability 71% vs 100% with deferral. Both recovered before the fault window closed, so recovery time is 0 s in both: the breaker did not delay recovery here. |
| Retry amplification | Naive stacked retries vs bounded retries with backoff, jitter and a 20% budget: strict success similar (80% vs 79%), but P50 success latency 735 ms vs 65 ms and 1.30 vs 1.13 payment requests per order. The naive configuration's success varied widely across trials (70% to 92%). |

Read these as *behaviour under these tuned scenario parameters on one shared host*, not as general claims. Known measurement limits: [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md), methodology: [`docs/BENCHMARK_METHODOLOGY.md`](docs/BENCHMARK_METHODOLOGY.md).

## Testing and verification

```bash
npm run lint && npm run typecheck
npm run test:unit            # algorithms with injected clocks, metrics, validation
npm run test:integration     # spawns the real services: faults, crashes, breakers, experiments, limits
npm run test:e2e             # Playwright against the production build (live backend + static fallback)
npm run verify               # everything above
```

Windows: `scripts\windows\test-all.cmd`. What each test proves: [`docs/TESTING.md`](docs/TESTING.md). Executed results and sandbox limitations: [`VERIFICATION_REPORT.md`](VERIFICATION_REPORT.md).

## Deployment (zero cost)

- **Render free web service** (UI + API + child-process services in one bounded instance): `render.yaml`, steps in [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md). Free-tier constraints (512 MB RAM, 0.1 CPU, spin-down after idle with cold starts up to about a minute, ephemeral disk; measured footprint of the five processes is about 315 MB idle and 385 MB peak) are documented there; the public profile scales load and enforces tight server-side limits so it cannot be used as a load-testing service.
- **Docker Compose** for the locally distributed architecture.
- **GitHub Pages static fallback** (`npm run build:static`): replays the recorded real experiments above, permanently labelled *not live infrastructure*.

No deployment URL is published yet: deploying requires your Render and GitHub accounts (see DEPLOYMENT.md).

## Design decisions in brief

Real processes and real HTTP for faults that are real; simulated service logic with finite worker pools so overload and cascades emerge naturally; algorithms implemented in-repo (no resilience libraries) so behaviour is understood and testable; open-loop load to avoid coordinated omission; strict outcome taxonomy so shedding cannot masquerade as speed; idempotency keys so retries are safe; in-memory bounded state so hosting stays free. More: [`docs/DESIGN_DECISIONS.md`](docs/DESIGN_DECISIONS.md).

## Limitations

Single host and loopback networking, load generator shares CPU with the services, services are models, short phases give small samples, no deadline propagation, in-memory history, and the public instance is heavily CPU-limited. Full list: [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md).

## Repository layout

```
server/src/resilience/   token bucket, circuit breaker, backoff + retry budget, bulkhead, resilient client
server/src/services/     gateway, catalog, order, payment, shared service base, process entry point
server/src/control/      orchestrator, load generator, metrics, comparison, validation, API, service manager
server/src/shared/       types, scenarios, limit profiles, metric definitions (shared with the UI)
server/src/cli/          benchmark runner      server/test/   unit + integration tests
web/src/                 React app (pages, charts, live and static backends)
e2e/                     Playwright tests      benchmarks/    recorded results
docs/                    architecture, algorithms, methodology, interview guide, resume, ...
scripts/                 dev, packaging, Windows launchers, benchmark summary
```

Packaging a clean source ZIP (excludes dependencies, secrets, caches, build output): `npm run package`.

## License

MIT, see [`LICENSE`](LICENSE).
