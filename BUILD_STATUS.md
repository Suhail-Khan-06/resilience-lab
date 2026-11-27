# BUILD_STATUS

Living log so any Claude Code session can resume this project. Final state after Phase 15 (branch `claude/funny-hypatia-77csgt`).

## Phases
| # | Phase | Status |
|---|-------|--------|
| 1 | Requirements and architecture | done |
| 2 | Repository and environment (npm workspaces `server`, `web`) | done |
| 3 | Backend and microservices | done |
| 4 | Fault injection and resilience algorithms | done |
| 5 | Metrics collection and benchmark orchestration | done |
| 6 | Frontend | done |
| 7 | Integration and bug fixing | done |
| 8 | Unit, integration, e2e tests | done (140 tests pass) |
| 9 | Real experiments and benchmark record | done (`benchmarks/`) |
| 10 | Free deployment configuration | done (Render blueprint, Compose, Pages workflow); not deployed |
| 11 | Documentation and resume materials | done |
| 12 | Independent code review | done (separate agent; see VERIFICATION_REPORT.md section 5) |
| 13 | Fix critical and high issues | done |
| 14 | Final verification | done (clean clone; see VERIFICATION_REPORT.md) |
| 15 | Commit, push | committed and pushed; PR blocked (see below) |

## Implemented features
All 24 core features requested: real HTTP between four process-isolated services, registration, health monitoring, configurable fault injection (errors, latency, hangs, process kill/restart), concurrent seeded workload, token bucket, circuit breaker, backoff with jitter, retry limits/eligibility/budget, timeouts, bulkhead, graceful degradation, health-based recovery detection, cancellation and cleanup, SSE metrics streaming, topology graph, timeline, protected vs unprotected paired runs with trials, JSON/CSV reports. Six scenarios, guided demo, static replay fallback, public/local limit profiles.

## Commands executed (final)
`npm ci`, `npm run lint`, `npm run typecheck`, `npm run test:unit` (86), `npm run test:integration` (36), `npm test -w web` (3), `npm run build`, `npm run build:static`, `npx playwright test` (15), `npm run bench -- --scenarios all --repeats 3 --seed 1337 --out ../benchmarks/results`, `docker compose config`, simulated Render start with measured memory, `npm run package`.

## Test results
See `VERIFICATION_REPORT.md`. All executed tests pass.

## Benchmark results
`benchmarks/RESULTS.md` (generated) and README table.

## Known bugs and limitations
No known failing tests. See `docs/LIMITATIONS.md`. Not executed in the sandbox: Docker Compose runtime, Render, GitHub Actions/Pages, Windows scripts.

## Unresolved blockers (need the owner)
- The GitHub repository has no branches, so a pull request cannot be opened until a base branch exists (see final message).
- Deploying to Render / enabling GitHub Pages needs the owner's accounts.

## Next actions
1. Create a base branch in GitHub (or merge the dev branch), enable Pages (Source: GitHub Actions), deploy with the Render blueprint.
2. Read `docs/INTERVIEW_GUIDE.md` (7-day roadmap) and run the exercises.
3. Optional: run the CI `containers` job to exercise Docker Compose.
