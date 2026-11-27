# BUILD_STATUS

Living log so any Claude Code session can resume this project. State after the final hardening pass (branch `claude/funny-hypatia-77csgt`).

## Phases
| # | Phase | Status |
|---|-------|--------|
| 1-7 | Requirements, repo, backend, algorithms, metrics, frontend, integration | done |
| 8 | Unit, integration, e2e tests | done: **159 tests pass** (96 unit, 44 integration, 3 web, 16 e2e) |
| 9 | Real experiments and benchmark record | done, **re-recorded after the hardening pass** (`benchmarks/`) |
| 10 | Free deployment configuration | done (Render blueprint, Compose, Pages workflow); not deployed |
| 11 | Documentation and resume materials | done; resume wording corrected for AI assistance |
| 12-13 | Independent review and fixes | done twice (feature review, then external audit hardening) |
| 14 | Final verification | done on a clean clone (`VERIFICATION_REPORT.md`) |
| 15 | Commit and publish | committed and **pushed** to `origin/claude/funny-hypatia-77csgt`; also delivered as `resilience-lab-final.zip`; no pull request opened (see below) |

## Hardening pass (this session)
- Circuit breaker permits are generation-aware (stale probe / closed-state outcomes ignored); window reset is O(1); 10 new deterministic tests, 7 confirmed to fail on the old implementation.
- Public profile isolation: per-experiment capability token for cancel; global reset and manual restart operator-only (`LAB_ADMIN_TOKEN`); UI adapts; integration and e2e tests.
- SSE: idempotent cleanup, per-IP entries removed at zero, regression tests (confirmed to fail on the old behaviour).
- Docs: test counts from executed results, complexity audit, similar vs inconclusive, isolation, AI-assistance wording.
- Benchmarks re-run: qualitatively unchanged, breaker transition counts identical, no dropped requests.

## Commands executed (final, clean clone)
`npm ci`, `npm run lint`, `npm run typecheck`, `npm run test:unit` (96), `npm run test:integration` (44), `npm test -w web` (3), `npm run build`, `npm run build:static`, `npx playwright test` (16); benchmark `npm run bench -- --scenarios all --repeats 3 --seed 1337 --out ../benchmarks/results`; Render-style public start with curl isolation checks, memory measurement and `SIGTERM`; `render.yaml` parsed; `docker compose config`; `npm run package`.

## Known bugs and limitations
No known failing tests. See `docs/LIMITATIONS.md`. Not executed in the sandbox: Docker Compose runtime, real Render deploy, GitHub Actions/Pages, Windows scripts.

## Unresolved blockers (need the owner)
- Pull request: the GitHub repository was empty, so the pushed branch is currently its only branch and there is no base to merge into. To get a reviewable PR, create a `main` (for example from an initial empty commit or a README) in GitHub, then open a PR from `claude/funny-hypatia-77csgt` into it. Nothing has been merged anywhere.
- Deploying to Render and enabling GitHub Pages need the owner's accounts.

## Next actions
1. Create the base branch and open the PR (above), let CI run, enable Pages (Source: GitHub Actions), deploy with the Render blueprint (`docs/DEPLOYMENT.md`).
2. Read `docs/INTERVIEW_GUIDE.md` and `docs/CODE_WALKTHROUGH.md`; do the exercises before using the resume bullets (see `docs/RESUME.md`).
