# Recruiter demo script (about 3 minutes)

Preparation: open the live deployment (wake it first if hosted on a free tier) or run locally with `npm start`. If only the static GitHub Pages build is available, say so explicitly: it replays recorded real runs.

## 0:00 Framing (20 s)
"This is ResilienceLab. It runs four real HTTP services as separate processes, injects real faults, runs the same workload with and without resilience mechanisms, and reports what the measurements show, including where protection does not help. Everything on the screen is measured, nothing is mocked."

## 0:20 Overview and topology (30 s)
- Overview: four services healthy, limits shown ("enforced by the server, not just this form").
- Topology: gateway -> catalog and order; order -> catalog and payment. "A payment failure travels up this chain."

## 0:50 One-click demo (80 s)
Press **Run the guided demo**. Narrate with the on-screen panel:
- Baseline: "everything succeeds."
- Fault: "payment returns 503 for every charge. Left: unprotected, orders fail. Right: protected, the breaker opens, retries are bounded, orders are accepted as deferred."
- Recovery: "protected has to wait for the breaker's open window; that is the cost."

## 2:10 Comparison (50 s)
Open the full comparison. Point to:
1. The generated conclusions: "strict success rate versus availability including degraded; degraded is never counted as success."
2. Latency chart: "success latency only; a fast rejection cannot make protection look faster."
3. Recovery analysis and breaker transitions table.
4. Trade-offs and caveats: "the tool states where the protected configuration was worse."
5. Download CSV/JSON: "reproducible report with seed and environment."

## 3:00 Close (20 s)
"The project was developed with an AI coding assistant and I have reviewed it. The resilience algorithms are implemented in the repository itself, without libraries, with unit tests using an injected clock; integration tests kill real processes; the public build is bounded for free hosting. Known limits are documented: single host, shared CPU, simulated services."

## Likely follow-ups
Why is protected sometimes worse? (breaker open window, rate limiter sheds legitimate load.) How do you prevent duplicate charges when retrying? (idempotency keys.) How do you know it is not fabricated? (raw JSON reports, CLI benchmark, tests assert counters against the gateway's own counts.)
