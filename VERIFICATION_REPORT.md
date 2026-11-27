# Verification report (final hardening pass)

What was actually executed, where, and what was not. Everything below was run in the authoring sandbox (Linux x64, 4 vCPU, 16 GB RAM, Node v22.23.5, npm 10.9.9, Chromium from the Playwright image). Nothing is claimed that was not run.

## 1. Clean-checkout run

A fresh `git clone` of the repository at commit `fb279f8` into an empty directory, run as a single script:

| Step | Command | Result |
|---|---|---|
| Clean install | `npm ci` | 358 packages installed from the lockfile |
| Lint | `npm run lint` | 0 errors, 0 warnings |
| Type check | `npm run typecheck` | 0 errors (server and web) |
| Unit tests | `npm run test:unit` | 9 files, **96 passed** |
| Integration tests | `npm run test:integration` | 5 files, **44 passed** (real child-process services) |
| Web unit tests | `npm test -w web` | 1 file, **3 passed** |
| Production build and static build | `npm run build`, `npm run build:static` | both succeeded (static build synced 7 recorded result files) |
| End-to-end | `npx playwright test` | **16 passed**: 12 live backend, 1 public-profile isolation, 3 static fallback |

**Total automated tests executed: 159** (96 + 44 + 3 + 16). The previous pass reported 140 (86 + 36 + 3 + 15). The difference is exactly this pass's additions: +10 unit tests (all in `circuitBreaker.test.ts`: generation-aware permits and O(1) reset), +8 integration tests (`isolation-and-streams.test.ts`: 5 public-isolation, 3 SSE-cleanup) and +1 e2e test (`public.isolation.spec.ts`). No existing test was removed or weakened; one assertion in `circuitBreaker.test.ts` was adapted to the new permit shape (`toEqual` became `toMatchObject` because permits now also carry a `generation`).

Commits after `fb279f8` change only: this report, `BUILD_STATUS.md`, `docs/TESTING.md`, `.gitignore` (one line) and `scripts/package-zip.mjs` (optional output file name). No source, test, benchmark or UI file changed; section 6 has the diff check.

## 2. Hardening changes and how each was verified
1. **Circuit breaker generations** (`server/src/resilience/circuitBreaker.ts`). Permits carry a generation that advances on every transition and on `reset()`; outcomes from any other generation are ignored. Window reset is now O(1) (counters only). Ten new deterministic unit tests (injected clock): stale successful and failed probes, stale closed-state failures and successes, probe-slot accounting across cycles, `reset()`, five consecutive recovery cycles, and the O(1) reset. **Mutation check:** the previous implementation was restored temporarily and 7 of the new tests failed against it; they pass on the new code.
2. **Public visitor isolation** (`api.ts`, `orchestrator.ts`, UI). Per-experiment capability token (24 random bytes, returned once, SHA-256 stored, constant-time compare); cancel requires it on the public profile; global reset and manual restart return 403 for visitors and need `LAB_ADMIN_TOKEN` (`x-admin-token`); same-origin checks, throttles, limits and local-profile behaviour unchanged. Tests: 5 integration tests (unrelated visitor cannot cancel with no/wrong/another experiment's token or cross-origin, cannot reset or restart any service; experiment completes undisturbed with all services up; owner can cancel; token useless afterwards; operator can reset; token never appears in read endpoints) and an e2e test with two separate browser contexts.
3. **SSE tracking** (`api.ts`). One idempotent cleanup on connection close: both timers cleared, orchestrator listener removed, client removed, per-IP entry deleted at zero. Three integration tests assert clients, timers, listeners and IP entries all return to baseline (client aborts and server-initiated drops, per-address cap). **Mutation check:** leaving the per-IP entry at zero made all three fail.
4. **Documentation:** test counts corrected from executed results; complexity audit (`docs/ALGORITHMS.md` table; `Array.shift`, `indexOf`/`splice`, window reset, breaker-log `filter`/`splice` described accurately; comments in `bulkhead.ts` and `lru.ts` corrected); `similar` vs `inconclusive` corrected in `BENCHMARK_METHODOLOGY.md`, `LIMITATIONS.md` and the code walkthrough; resume wording rewritten to describe AI-assisted development accurately.

## 3. Benchmarks re-recorded
The circuit breaker is on the measured path, so the full benchmark was re-run on the final code (`npm run bench -- --scenarios all --repeats 3 --seed 1337`, 36 runs, no dropped client requests). Compared with the previous recording:
- **Circuit-breaker transition counts per run are identical** in every scenario that uses a breaker (for example 11 and 9 per protected run for payment-outage and crash-recovery).
- All differences are within run-to-run noise (typically under 1 percentage point or a few milliseconds). One verdict changed: *retry-amplification, orders strict success* went from `inconclusive` to `similar` (medians 68.9%/66.7% before, 68.7%/66.7% now; the ranges overlapped both times).
- Quoted figures in `README.md` and `docs/RESUME.md` were updated where the third significant digit moved (for example catalog-latency unprotected P50 1376 to 1395 ms, traffic-surge protected P95 71 to 70 ms, retry-amplification P50 738/64 to 735/65 ms). `benchmarks/RESULTS.md` was regenerated by script.
- Screenshots were not regenerated: no local-mode UI changed; the public-mode UI differences (Clear view, disabled restart) are covered by the e2e test.

## 4. Public deployment (Render-style) and static fallback re-verified
Built server started exactly as `render.yaml` does, with the public profile, `TRUST_PROXY=1` and `node --max-old-space-size=192 --max-semi-space-size=4 server/dist/server.js`:
- `/healthz` OK; `/api/config` reports `name: public`, `requireOwnerToken: true`, `globalControls: false`, `maxRps: 80`.
- A public compare experiment (cascading-timeouts, default public parameters) completed through the API. During it, with `curl` as an unrelated visitor: cancel without token, with a wrong token, and cross-origin with the right token all returned **403**; reset and restart returned **403**; the owner token appeared in no read endpoint.
- Memory across the five Node processes: **315 MB idle, 334 MB during a run, 376 MB after it** (earlier peak observation 383 MB) against the 512 MB free-tier limit; the guard (total RSS, 450 MB) is unchanged.
- Process lifecycle (manual, not in the automated suite): `SIGTERM` during a running experiment logged the shutdown, exited in about 1 s and left 0 child services; earlier, `kill -9` of the control plane left 0 children 5 s later.
- `render.yaml` parsed with a YAML parser: web service, free plan, Node runtime, `/healthz` health check, build `npm ci --include=dev ... && npm run build`, the start command above, env `LAB_PROFILE=public`, `HOST`, `TRUST_PROXY`, `NODE_VERSION`.
- Static fallback: `npm run build:static` succeeded; the 3 static e2e tests passed (banner "not live infrastructure", no `/api` calls, replay, JSON/CSV downloads, labelled demo replay).

## 5. Not executed (verification limits)
| Item | Why | How to verify |
|---|---|---|
| Docker Compose runtime and `docker build` | Docker CLI present, no daemon | `docker compose config` passes with a token set; CI `containers` job builds, starts the stack and runs an experiment |
| Real Render deployment and its resource limits | Needs the owner's Render account; Render docs host unreachable from the sandbox (limits taken from search results quoting the docs) | Follow `docs/DEPLOYMENT.md`; watch `/healthz` (reports total RSS) |
| GitHub Actions and Pages | No runner here; the commands they run were executed locally | Push, then open the Actions tab |
| Windows scripts | No Windows host | `scripts\windows\setup.cmd`, `start.cmd`; Node code uses `fileURLToPath` |
| Browsers other than Chromium, visual regression | Out of scope | n/a |
| Pull request | The GitHub repository had no branches, so there is no base branch to open a PR against. The branch itself was pushed successfully (`origin/claude/funny-hypatia-77csgt`) after an earlier push had been refused with 403 | Create a base branch on GitHub, then open the PR |

## 6. Diff check between the verified clone and the packaged commit
`git diff --stat fb279f8 HEAD` (the verified clone vs the packaged commit) lists exactly: `.gitignore` (+1), `BUILD_STATUS.md`, `VERIFICATION_REPORT.md`, `docs/TESTING.md`, `scripts/package-zip.mjs` (+2/-2). The packaged ZIP was additionally unpacked into an empty directory and `npm ci`, `npm run lint`, `npm run typecheck`, `npm run test:unit` and `npm run build` were run on it (results in the final message of this pass).

## 7. Earlier review fixes (still in place)
Crash-counter merging, crash/restart race, CSRF same-origin check, SSE backpressure and caps, never-recovered handling, memory guard counting the process tree, run quiescence, `fileURLToPath`, constant-time token compares, orphan-proof children, status finalised after cleanup. See git history.

## 8. Remaining limitations
Listed in `docs/LIMITATIONS.md`: single host and shared CPU, simulated services, short phases and small samples, per-hop retry limits, no deadline propagation, in-memory state, bearer-token (not account-based) isolation, memory guard blind to child memory in Compose mode, and the deliberate catalog-latency "0% by construction" result.
