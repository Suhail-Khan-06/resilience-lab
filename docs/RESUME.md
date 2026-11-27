# Resume material

Only functionality that exists in this repository and numbers that appear in `benchmarks/RESULTS.md` are used. Replace `<link>` with your repository URL. Do not add a live-demo link unless you actually deploy it (see `DEPLOYMENT.md`). Be ready to say the project was built with AI assistance and that you can explain and modify the code (see `INTERVIEW_GUIDE.md`).

## Title

**ResilienceLab: Chaos Engineering and Automated Resilience Evaluation Platform** (TypeScript, Node.js, React)

## Stack

TypeScript, Node.js, Express, React, Vite, Recharts, React Flow, Server-Sent Events, Vitest, Playwright, Docker / Docker Compose, GitHub Actions, Render (free tier), zod

## Resume bullets (choose 3 or 4)

1. Built a chaos-engineering platform with four independently running HTTP microservices (gateway, catalog, order, payment) that injects real faults (HTTP errors, latency, hung requests, `SIGKILL` crashes, traffic surges) and runs seeded, reproducible protected-vs-unprotected experiments across six scenarios.
2. Implemented from scratch, without resilience libraries: token-bucket rate limiter, sliding-window circuit breaker (closed/open/half-open), exponential backoff with full jitter and retry budgets, bulkheads, deadlines, and idempotency-key-protected retries so duplicate requests never create a second charge (verified by concurrent-duplicate integration tests).
3. Designed metrics that cannot flatter the system: separate success/failure/rejection latency, strict success vs degraded availability, open-loop load generation to avoid coordinated omission, recovery-time detection. Measured results over 3 paired trials per scenario, for example: without isolation a slow payment dropped catalog read success to 22% (100% with timeouts, bulkheads and breaker); a token bucket cut P95 latency from 1377 ms to 71 ms but shed 36% of requests (strict success 91.4% to 63.7%).
4. Shipped with 142 automated tests (86 unit with injected clocks, 36 integration against real child-process services, 3 web, 15 Playwright end-to-end), GitHub Actions CI, Docker Compose deployment, a bounded free-tier Render configuration with server-side resource limits, and a static GitHub Pages fallback that replays recorded real runs.

Shorter variants (if space is tight): bullets 1 + 2 + 3.

## Optional longer description

ResilienceLab is an interactive engineering tool for studying how resilience mechanisms change the behaviour of a microservice system under failure. A Node.js control plane spawns four HTTP services as separate processes (or containers), injects seeded faults through an authenticated admin API, drives an open-loop workload through the gateway, and measures client-observed outcomes. Each scenario has baseline, fault and recovery phases and can be run unprotected, protected, or as a paired comparison with repeated trials; the report separates successes from degraded responses and rejections, includes percentiles, recovery time, retry amplification and circuit-breaker transitions, and generates conclusions that state trade-offs and unexpected results (for example, rate limiting improved latency but lowered goodput; bounded retries had similar success to naive stacked retries (overlapping trial ranges) at a fraction of the latency). The React workspace has a live experiment lab, an interactive service-topology graph, benchmark comparison with JSON/CSV export, and a one-click guided demo. Server-side limits and strict input validation confine load and faults to the bundled services, so a free Render instance can host it safely.

## Claims you must NOT make
- A live URL, users, stars or traffic figures (none exist).
- "Production-grade" or "scales to millions": it is a single-host educational environment (see `LIMITATIONS.md`).
- That protection "always" improves results: the data shows several cases where it did not.
