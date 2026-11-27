# Testing

Run everything: `npm run verify` (lint, typecheck, unit, integration, build, end-to-end). Individual layers below. Executed results are in `VERIFICATION_REPORT.md`.

| Layer | Command | Count | Notes |
|---|---|---|---|
| Lint | `npm run lint` | | ESLint flat config, typescript-eslint |
| Types | `npm run typecheck` | | `tsc --noEmit` for server and web |
| Unit | `npm run test:unit` | 86 | Pure logic with injected clocks and fake `fetch` |
| Integration | `npm run test:integration` | 36 | Spawns the real services and control plane |
| Web unit | `npm test -w web` | 3 | Formatting and chart helpers |
| End-to-end | `npm run test:e2e` | 15 | Playwright on the production build: 12 against the live backend, 3 against the static fallback |

## What proves what

| Requirement | Test |
|---|---|
| Circuit breaker transitions (closed, open, half-open, re-open, sliding window, stale outcomes) | `server/test/unit/circuitBreaker.test.ts`; live: `integration/resilience-live.test.ts` ("circuit breaker opens ...") asserts the exact transition sequence from a real service |
| Retry exhaustion, eligibility, 4xx not retried, idempotency key forwarded, retry budget | `unit/resilientClient.test.ts`, `unit/backoff.test.ts`; live: payment receives exactly `1 + maxRetries` requests |
| Backoff and jitter | `unit/backoff.test.ts` (doubling, cap, bounds, reproducible seed), `unit/resilientClient.test.ts` (measured delay) |
| Timeout enforcement | `unit/resilientClient.test.ts`; live: slow catalog cut off at the configured deadline (504 in ~150 ms) |
| Token bucket correctness | `unit/tokenBucket.test.ts` (burst, refill, ceiling, atomic multi-token, long-run rate); live: gateway sheds with 429 |
| Bulkhead limits | `unit/bulkhead.test.ts` (never exceeds limit under contention); live: slow payment starves reads without bulkheads, not with them |
| Actual service failure and restart | `integration/services.test.ts` (SIGKILL, health detection, new pid), `integration/experiments.test.ts` (crash scenario events and recovery) |
| Fault injection on live HTTP services | `integration/services.test.ts` (errors, latency, hangs released on clear, capacity queueing) |
| Metrics accuracy | `unit/metrics.test.ts` (percentiles, rates, separation of latencies, rejected never success, recovery time); `integration/experiments.test.ts` (client totals equal the gateway's own received count, phases and timeline partition exactly) |
| Idempotency / no duplicate charges | `integration/services.test.ts` (4 concurrent duplicates, concurrent duplicate orders), `resilience-live.test.ts` (flaky payment, one charge per success) |
| Experiment cancellation and cleanup | `integration/experiments.test.ts` (cancel mid-crash: partial results kept, all services up, faults cleared, new run can start); e2e cancel test |
| Invalid input rejection | `unit/validation.test.ts`, `integration/experiments.test.ts` (400s), e2e (server error shown in the UI) |
| Public resource limits | `unit/validation.test.ts`, `integration/public-limits.test.ts` (rate, concurrency, duration, repeats, retries, timeout, per-client start throttle) |
| Admin API protection | `integration/services.test.ts` (401 without token, invalid fault configs rejected), registration endpoint tests |
| SSE streaming | `integration/experiments.test.ts` (hello, health, progress, tick, event, experiment_done) |
| Frontend functionality | `e2e/live.*.spec.ts`: overview, navigation, docs, topology + restart, connection loss, phone layout, full experiment from the UI with downloads, guided demo, cancel, reset |
| Static fallback labelled as not live | `e2e/static.fallback.spec.ts` (banner, no API calls, replay, downloads) |

## Not covered
- Docker Compose runtime is validated by `docker compose config` locally and by the CI `containers` job; it could not be executed in the authoring sandbox.
- Render deployment: configuration only; requires the owner's account.
- No browser matrix beyond Chromium; no visual regression tests; no load test of the control plane itself.

## Determinism notes
Unit tests inject clocks, so they are deterministic. Integration and e2e tests involve real timers, processes and sockets: assertions use generous bounds (for example latency greater than X, not equal to X). Tests run in one worker, one file at a time, because the backend permits one experiment at a time.
