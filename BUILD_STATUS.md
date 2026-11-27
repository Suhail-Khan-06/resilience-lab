# BUILD_STATUS

Living log so any Claude Code session can resume this project. Updated at each milestone.

## Phases
| # | Phase | Status |
|---|-------|--------|
| 1 | Requirements and architecture | done |
| 2 | Repo and dev environment | done (npm workspaces: `server`, `web`) |
| 3 | Backend and microservices | done |
| 4 | Fault injection and resilience algorithms | done |
| 5 | Metrics collection and benchmark orchestration | done |
| 6 | Frontend | pending |
| 7 | Integration and bug fixing | in progress |
| 8 | Unit, integration, e2e tests | unit + integration done; e2e pending |
| 9 | Real experiments and benchmark record | pending (quick sanity runs done) |
| 10 | Free deployment config | pending |
| 11 | Documentation and resume materials | pending |
| 12-14 | Independent review, fixes, final verification | pending |
| 15 | Commit, push, PR | pending |

## Implemented so far
Services as separate OS processes (gateway, catalog, order, payment), explicit registration, health monitor, fault engine
(latency, errors, hangs, process kill), token bucket, circuit breaker, backoff+jitter, retry budget, bulkhead, timeouts,
idempotency keys, graceful degradation, metrics collector, recovery-time detection, paired comparison engine, SSE streaming,
JSON/CSV reports, input validation with public/local limit profiles, benchmark CLI.

## Commands executed (server workspace)
- `npx vitest run test/unit` -> 78 passed
- `npx vitest run test/integration` -> 24 passed (services, live resilience, experiments, public limits)
- `npx tsx src/cli/benchmark.ts --quick` sanity runs for all scenarios (not the official record)

## Known bugs / blockers
- Docker daemon is not available in the build sandbox: compose file can be validated (`docker compose config`) but not run.
- render.com docs are not reachable from the sandbox; free-tier limits were verified through web search results only.

## Next actions
Frontend, e2e tests, official benchmark run, docs, deployment files, CI, review.
