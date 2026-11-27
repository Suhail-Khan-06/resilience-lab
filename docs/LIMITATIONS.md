# Known limitations

Be explicit about these when presenting the project.

## Measurement validity
- **Single host, loopback networking.** No real latency, loss or bandwidth limits. Compare configurations with each other, not with production.
- **Shared CPU.** The load generator, control plane and all services share the same machine (and in process mode the same kernel scheduler). Under heavy load the generator can distort measurements; `client_dropped` and peak concurrency are reported to expose saturation.
- **Simulated services.** State is in memory and service times are modelled. Faults are real at the HTTP and process level, but service behaviour is a model, not a production system.
- **Small samples.** A 24 s run at 40 req/s yields about 500 requests in the fault phase or fewer; tail percentiles from small samples are unstable. Use repeated trials. The comparison distinguishes *similar* (medians within tolerance) from *inconclusive* (medians differ beyond tolerance but the trial min-max ranges overlap); with only 3 trials, ranges are coarse and a disjoint-range "better/worse" is evidence, not proof.
- **Resolution.** Timelines and recovery time use 0.5 s buckets (recovery resolution 0.5-1 s). Latency timer resolution is about 1 ms.
- **Recovery definition** is success-rate based. It does not capture latency recovery, queue drain time or data reconciliation.
- **Scenario parameters are tuned** (capacities, rates, timeouts) so each mechanism's effect is observable. Results show the mechanisms' behaviour under these settings, not general superiority.

- **Counters across a crash.** A killed service restarts with empty in-memory counters. The orchestrator snapshots its counters immediately before the kill and adds them to the end-of-run read; requests handled in the few milliseconds between snapshot and kill are not counted.
- **Run isolation.** Before each run the orchestrator waits (up to 10 s) for in-flight and queued requests of the previous run to drain, then resets all service state. If a service is still busy after that, the run starts anyway.
- **Retry limits are per hop.** `maxRetries` bounds each client; with retries enabled at both gateway-to-order and order-to-payment one order can generate up to `(1 + r)^2` payment attempts. That stacking is deliberate in the retry-amplification scenario.
- **Aggressive-timeout scenario.** In catalog-latency the protected timeout (250 ms) is below the minimum injected latency (300 ms), so protected strict success is zero by construction. The scenario measures what stale-cache fallback and fast failure buy, not whether a better-tuned timeout would do well.
- **Planned vs actual duration.** The experiment-duration limit uses the planned duration plus a fixed 4 s overhead per run; real setup/drain overhead can be larger (each run has its own watchdog).

## System behaviour
- No deadline propagation: when a client gives up, upstream work already in flight continues.
- Circuit breakers are per process (gateway and order each keep their own state); there is no shared breaker state across instances because there is one instance of each service.
- Deferred payments are only counted and acknowledged; there is no reconciliation worker.
- Idempotency stores are bounded LRUs: a key evicted after 5000 newer keys would no longer be deduplicated.
- Health checks are shallow on purpose (a gray-failing service still answers `/health`); breakers, not health checks, detect gray failure.
- One experiment at a time; history is in memory and lost on restart. Public-instance isolation is lightweight: cancelling needs the per-experiment capability token returned to the visitor who started it (bearer secret, kept in that browser's `localStorage`, so XSS or a shared browser profile would expose it), and global reset and manual service restart are unavailable to visitors (operator-only via `LAB_ADMIN_TOKEN`). There are still no user accounts: any visitor can start an experiment (throttled per client address, 6 per minute) and thereby occupy the single experiment slot, and everyone can watch every experiment's live stream. The local profile has no isolation because it is meant for a single trusted user bound to localhost.
- In Docker Compose mode the control plane cannot read child memory, so the memory guard counts only its own process there.
- `/internal/register` stores what services report (used for the topology and health view) but never uses it for routing.

## Deployment
- **Public (Render free):** about 512 MB RAM and a fraction of a CPU, spin-down after idle (cold start up to about a minute), ephemeral filesystem, monthly instance-hour allowance. Results are CPU-bound and not comparable with local results. See `DEPLOYMENT.md`.
- **Docker Compose** has been validated with `docker compose config` and is smoke-tested in CI, but was not run in the authoring sandbox (no Docker daemon).
- **Static GitHub Pages** build replays recorded runs; it cannot inject faults.
- Security model assumes a trusted host: the admin token protects the fault API from other local users only as far as loopback binding and token secrecy go.
