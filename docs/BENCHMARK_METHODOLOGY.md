# Benchmark methodology

## What is measured
Client-observed HTTP outcomes and timings of requests issued by the workload generator to the gateway. Service-side counters (retries, breaker rejections, payment requests, committed charges) are read from the services' admin API at the end of each run and are used only for the secondary metrics (amplification, retry attempts, duplicate prevention). Precise metric definitions are in the app (Documentation page, from `METRIC_DEFINITIONS` in `server/src/shared/scenarios.ts`).

Key rules:
- A request is exactly one of `success`, `degraded`, `failed`, `timeout`, `rate_limited`, `rejected`.
- **Strict success rate** = success / total. Degraded and rejected responses never count as success.
- **Success latency** (P50/P95/P99) includes successes only. Failure, degraded and rejection latencies are separate distributions.
- Requests the generator itself could not send (in-flight cap) are `client_dropped`: excluded from totals, always reported.

## Experiment design
1. **Phases:** baseline (healthy), fault, recovery. Defaults 6 s / 10 s / 8 s; recovery time is measured from the end of the fault phase.
2. **Equivalent workloads:** both configurations in a pair use the same seed, arrival schedule, request mix, hot-item skew and fault parameters. Repeat `r` uses seed `base + r`; the order inside a pair alternates between repeats to cancel order bias.
3. **Fresh state per run:** services are reset (caches, breakers, idempotency stores, counters, RNG seeds), 20 warm-up requests open connections and warm the JIT, then services are reset again so warm-up never contaminates measurements.
4. **Repeated trials:** the official benchmark runs 3 paired trials per scenario. The comparison reports medians and min-max ranges across trials and assigns one verdict per metric: **similar** when the medians are within the tolerance below; **inconclusive** when the medians differ by more than the tolerance but the min-max ranges of the two configurations overlap (the difference is not established by these trials); **better** or **worse** only when the difference exceeds the tolerance and the ranges are disjoint. With a single trial there are no ranges, so a difference beyond tolerance is reported as better/worse and the report carries a caveat that no variance estimate exists. For recovery time a trial that never recovered counts as the worst possible value, and a majority of non-recovering trials is reported as "never recovered". Metrics without a better/worse direction (rejection rate, retry counts, breaker transitions) are descriptive. Verdict thresholds: rates 2 percentage points, latency 10% or 5 ms, throughput 5% or 1 req/s, recovery 0.5 s.
5. **Environment recorded:** every result stores Node version, OS, CPU model and count, memory, deployment mode and profile, seed and full parameters.

## Reproducing the official results
```bash
npm ci && npm run build
npm run bench -- --scenarios all --repeats 3 --seed 1337 --out ../benchmarks/results
```
Do not use the machine while it runs (about 17 minutes). Windows: `scripts\windows\benchmark.cmd`. Results are written to `benchmarks/results/<scenario>.json` (full reports including per-bucket timelines) and `index.json`. Numbers will differ on other hardware; the qualitative behaviour should hold. Seeds control request generation and fault decisions; thread/process scheduling and OS timing are not controlled, so run-to-run variation is expected and is what the trials quantify.

## Threats to validity
See `LIMITATIONS.md`. In short: single shared host, simulated services, tuned scenario parameters, small samples in short phases, and a generator that competes for CPU.

## What would strengthen it
Run the generator on a separate host, increase trials and phase lengths, add confidence intervals (bootstrap), randomise pair order fully, and validate against a real service.
