# Resume material

## Read this first: describing AI assistance honestly

This project was designed, implemented and tested by **Claude Code (an AI coding assistant) working autonomously from your brief**; you did not write the code line by line. A resume line is a claim about *you*, so:

- Say that AI assistance was used. Every bullet below is written in a form that does so, and the README says it too. Recruiters and interviewers ask about this; a clear, calm answer ("I specified the project, used Claude Code to build it, and then read, ran and tested it so I can explain it") is far better than being found out.
- Only keep a claim that is true for you **after** you have done the work behind it: read the code (`docs/CODE_WALKTHROUGH.md`), run the tests and the benchmark yourself, and completed the 7-day plan in `docs/INTERVIEW_GUIDE.md`. If you have not yet done that, do not submit the bullets that say "can explain" or "reviewed".
- Do not write "implemented from scratch" or "I built" in a way that implies you hand-wrote the algorithms. Use the verbs below ("developed with", "directed", "reviewed", "validated").
- Be ready for the follow-up: "Which part did the AI write? Show me." Use the exercises in the interview guide to make some modifications yourself; then you can truthfully say you extended it.
- Only functionality that exists in this repository and numbers that appear in `benchmarks/RESULTS.md` are used below. Replace `<link>` with your repository URL. Do not add a live-demo link unless you actually deploy it (see `DEPLOYMENT.md`).

## Title

**ResilienceLab: Chaos Engineering and Automated Resilience Evaluation Platform** (AI-assisted project; TypeScript, Node.js, React)

## Stack

TypeScript, Node.js, Express, React, Vite, Recharts, React Flow, Server-Sent Events, Vitest, Playwright, Docker / Docker Compose, GitHub Actions, Render (free tier), zod

## Resume bullets (choose 3 or 4)

1. Specified and directed (using Claude Code for implementation) a chaos-engineering platform: four independently running HTTP microservices (gateway, catalog, order, payment) with real fault injection (HTTP errors, latency, hung requests, `SIGKILL` crashes, traffic surges) and seeded, reproducible protected-vs-unprotected experiments across six scenarios.
2. Project includes custom implementations (no resilience libraries) of a token-bucket rate limiter, a generation-aware sliding-window circuit breaker (closed/open/half-open), exponential backoff with full jitter and retry budgets, bulkheads, deadlines, and idempotency-key-protected retries so duplicate requests never create a second charge (verified by concurrent-duplicate integration tests). Reviewed the design and ran the test suites; can explain each algorithm and its trade-offs.
3. Defined and validated honest metrics: separate success/failure/rejection latency, strict success vs degraded availability, open-loop load generation to avoid coordinated omission, recovery-time detection. Measured results over 3 paired trials per scenario, for example: without isolation a slow payment dropped catalog read success to 22% (100% with timeouts, bulkheads and breaker); a token bucket cut P95 latency from 1377 ms to 70 ms but shed 36% of requests (strict success 91.4% to 63.7%).
4. Delivered with __TESTCOUNT__ automated tests (__UNIT__ unit with injected clocks, __INTEG__ integration against real child-process services, __WEB__ web, __E2E__ Playwright end-to-end), GitHub Actions CI, Docker Compose deployment, a bounded free-tier Render configuration with server-side resource limits and per-visitor experiment isolation, and a static GitHub Pages fallback that replays recorded real runs.

Shorter variants (if space is tight): bullets 1 + 2 + 3. A one-line project description if the resume has room for nothing else: "AI-assisted (Claude Code) chaos-engineering platform: real fault injection into four HTTP services, with measured protected-vs-unprotected resilience comparisons."

## Optional longer description

ResilienceLab is an interactive engineering tool for studying how resilience mechanisms change the behaviour of a microservice system under failure. It was developed with an AI coding assistant (Claude Code) from a detailed specification; the author reviewed, ran and tested it. A Node.js control plane spawns four HTTP services as separate processes (or containers), injects seeded faults through an authenticated admin API, drives an open-loop workload through the gateway, and measures client-observed outcomes. Each scenario has baseline, fault and recovery phases and can be run unprotected, protected, or as a paired comparison with repeated trials; the report separates successes from degraded responses and rejections, includes percentiles, recovery time, retry amplification and circuit-breaker transitions, and generates conclusions that state trade-offs and unexpected results (for example, rate limiting improved latency but lowered goodput; bounded retries had similar success to naive stacked retries, with overlapping trial ranges, at a fraction of the latency). The React workspace has a live experiment lab, an interactive service-topology graph, benchmark comparison with JSON/CSV export, and a one-click guided demo. Server-side limits, strict input validation and per-visitor capability tokens confine load and faults to the bundled services and stop one visitor disrupting another, so a free Render instance can host it safely.

## How to answer "did you write this?"

> "I wrote the specification and drove the build with Claude Code, then I read the code, ran the tests and benchmarks myself, and I can walk through the design: for example how the circuit breaker's generations prevent stale outcomes from corrupting its state, why retries need idempotency keys, and why a fast rejection must not count as a success. I also changed X myself." (Only say the last sentence once it is true.)

## Claims you must NOT make
- That you personally wrote the code, or wrote it "from scratch".
- A live URL, users, stars or traffic figures (none exist).
- "Production-grade" or "scales to millions": it is a single-host educational environment (see `LIMITATIONS.md`).
- That protection "always" improves results: the data shows several cases where it did not.
