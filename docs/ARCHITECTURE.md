# Architecture

ResilienceLab is a control plane plus four bundled HTTP services. The control plane injects real faults into the services, drives a seeded workload through the gateway, measures what the client sees, and compares configurations with and without resilience mechanisms.

## Components

```mermaid
flowchart LR
  subgraph CP[Control plane: one Node process]
    UI[React dashboard<br/>static files]
    API[REST + SSE API<br/>validation, limits]
    ORCH[Experiment orchestrator]
    LG[Load generator<br/>open-loop, seeded]
    MET[Metrics collector<br/>comparison + reports]
    SM[Service manager<br/>spawn, kill, restart, health]
    UI --> API --> ORCH
    ORCH --> LG
    LG --> MET
    ORCH --> SM
  end
  subgraph SVC[Bundled services: separate OS processes or containers]
    GW[Gateway<br/>rate limiter, bulkheads, breakers, stale cache]
    CAT[Catalog]
    ORD[Order<br/>idempotency, breakers, deferral]
    PAY[Payment<br/>idempotent charge]
    GW --> CAT
    GW --> ORD
    ORD --> CAT
    ORD --> PAY
  end
  LG -- "HTTP /api/*" --> GW
  SM -. "admin API: reset, fault, state, events (token, loopback)" .-> GW & CAT & ORD & PAY
  GW & CAT & ORD & PAY -. "POST /internal/register" .-> API
```

| Requirement | Where it lives |
|---|---|
| Interactive dashboard | `web/src` (React, TypeScript, Vite, Recharts, React Flow) |
| Experiment orchestrator | `server/src/control/orchestrator.ts` |
| Concurrent workload generator | `server/src/control/loadGenerator.ts` |
| API gateway, catalog, order, payment | `server/src/services/*.ts`, entry `runService.ts` |
| Fault injection engine | `server/src/faults/faultEngine.ts` + admin API in `services/serviceBase.ts` |
| Resilience middleware | `server/src/resilience/*.ts` (`ResilientClient` composes them) |
| Real-time metrics collector | `server/src/control/metrics.ts` + SSE in `control/api.ts` |
| Benchmark comparison engine | `server/src/control/comparison.ts` |
| Reporting | `control/report.ts` (CSV), JSON endpoints in `control/api.ts` |
| Service registration / health | `POST /internal/register`, `control/serviceManager.ts` |

## Service dependencies

Gateway calls catalog (`GET /items/:id`) and order (`POST /orders`). Order calls catalog (price lookup) and payment (`POST /charge`). A payment failure therefore becomes an order failure and, one hop up, a gateway error; a slow payment holds order workers and then gateway workers, which can starve unrelated catalog reads. That chain is what the cascading-timeouts scenario measures.

Each service models **finite capacity**: a request occupies one worker slot for its whole lifetime, slots and queue are bounded (`WorkPool`), and the service time is modelled. Defaults are in `DEFAULT_POOLS` (`server/src/shared/scenarios.ts`). Latency faults are injected *inside* the slot, so slow dependencies collapse capacity the way a blocking server would.

## Request path

```mermaid
sequenceDiagram
  participant C as Load generator
  participant G as Gateway
  participant O as Order
  participant K as Catalog
  participant P as Payment
  C->>G: POST /api/orders (Idempotency-Key)
  G->>G: token bucket (429 if empty)
  G->>G: worker slot (queue or 503 overload)
  G->>O: ResilientClient: bulkhead, breaker, timeout, retry
  O->>K: GET /items/:id (retry-eligible)
  K-->>O: price
  O->>P: POST /charge (Idempotency-Key, retry-eligible)
  P-->>O: 201 or replay of stored result
  O-->>G: 201 paid, or 202 pending_payment + x-degraded
  G-->>C: response (x-rejected-by marks deliberate shedding)
```

## Experiment lifecycle

```mermaid
stateDiagram-v2
  [*] --> Validate
  Validate --> Rejected: invalid or over limit (400/409/429/503)
  Validate --> Prepare
  Prepare: ensure services up, clear faults, reset + configure, warm up, reset again
  Prepare --> Baseline
  Baseline --> Fault: apply faults / kill process
  Fault --> Recovery: clear faults, ensure restart
  Recovery --> Collect
  Collect --> Cleanup: read counters, build result
  Baseline --> Cleanup: cancel / timeout / memory limit
  Fault --> Cleanup: cancel / timeout / memory limit
  Recovery --> Cleanup: cancel / timeout / memory limit
  Cleanup --> [*]: faults cleared, services up, result stored
```

`Orchestrator.execute` always runs `cleanup()` in a `finally` block: faults are cleared on every service (which also releases hung requests), crashed services are restarted, and the monitor returns to its idle interval. A per-run watchdog aborts runs that exceed their time budget.

## Control and security boundaries

- The only things users can choose are a scenario id, a mode, bounded numbers and booleans. Request schemas are strict (`zod`, unknown keys rejected). There is no field that accepts a URL, host, command or file path, so load and faults can only reach the four bundled services.
- Services bind to `127.0.0.1` in process mode and sit on an `internal: true` Docker network in Compose mode. Their admin API requires a per-boot random token (`x-lab-token`, constant-time compare).
- Visitor isolation (public profile): `POST /api/experiments` returns a random capability token once; cancel requires it (server keeps only a SHA-256 hash, constant-time compare). Global reset and manual restart require the operator token (`LAB_ADMIN_TOKEN`). Local profile: open, for one trusted user.
- Server-side limits (`LimitProfile`): rate, in-flight, phase and run length, total requests per run, repeats, retries, timeouts, crash downtime, stored experiments, SSE clients, per-client experiment starts per minute, total RSS of the control plane and its child services, and one experiment at a time.

## Deployment shapes

| | Local distributed | Public bounded | Static fallback |
|---|---|---|---|
| Services | 4 containers (`docker-compose.yml`) | 4 child processes in one instance | none |
| Control plane | `lab` container, `SERVICE_MODE=remote` | same process serves UI + API | none |
| Crash | container exit, Docker restart policy, crash marker delays boot | `SIGKILL`, supervisor restarts after `downMs` | not available |
| Limits | `local` profile | `public` profile, rates and capacities x0.25 | n/a |
| Data | live | live (ephemeral) | recorded real runs, replay only |

See `DEPLOYMENT.md`.
