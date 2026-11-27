# Design decisions

Each entry: decision, why, alternative and its cost.

| # | Decision | Why | Alternative and trade-off |
|---|---|---|---|
| 1 | Implement breaker, token bucket, retry, bulkhead from scratch | The goal is to demonstrate and understand the algorithms; each is small, constant-time per decision (queue handover aside, see ALGORITHMS.md) and unit-testable with an injected clock | `opossum`/`cockatiel`: less code, but hides the behaviour being evaluated |
| 2 | Services as real OS processes (not in-process objects) | Faults must be real: `SIGKILL`, connection refused, genuine socket timeouts | In-process stubs are faster but make fault injection fake |
| 3 | Services are simulated but communicate over real HTTP; finite worker pools with bounded queues | Gives realistic queueing, overload and cascades without a database; keeps hosting free | Real databases/brokers would add realism and cost, plus mandatory external infra |
| 4 | Fault injection inside the service, driven by an authenticated admin API | No privileged host access, works the same in process and container mode, seeded and resettable | Toxiproxy/tc/netem inject at the network layer (more realistic packet-level faults) but need privileges and extra tools |
| 5 | Latency fault holds a worker slot | Models a blocking server; shows why slow beats dead | Releasing the slot would model async servers and hide capacity collapse |
| 6 | Control plane and load generator in one Node process | One free instance; simple | A separate generator process/host removes CPU contention (documented limitation) |
| 7 | Open-loop load with an in-flight cap and reported drops | Avoids coordinated omission; honest about generator saturation | Closed-loop is simpler but under-reports latency when the system slows down |
| 8 | Five-way outcome taxonomy; strict success excludes degraded and rejected | A fast rejection must never look like a performance win | A single "error rate" is easier to read but gameable by shedding |
| 9 | Success latency reported separately from failure and rejection latency | Mixing them makes protection look faster by failing fast | One distribution is simpler but misleading |
| 10 | Nearest-rank percentiles on raw samples | Exact, simple, bounded by the request cap | HDR/t-digest for unbounded streams (more memory-efficient, approximate) |
| 11 | Paired runs alternate order across trials, same seed per pair | Equivalent workloads; reduces order and warm-up bias | Interleaving at request level would be fairer but needs two live system copies |
| 12 | Retry only with idempotency keys; payment and order store results per key | Retries must never create a second charge or order | At-most-once only (no retries) is safe but lowers availability |
| 13 | Retry budget plus optional "stacked" layers to demonstrate amplification | Shows the metastable-failure mechanism, not just the fix | Per-call max retries only: simpler, but retries still multiply under load |
| 14 | Deferred payment and stale cache as the graceful-degradation fallbacks | Realistic business trade-offs that must be labelled degraded | Failing fast is simpler but less available |
| 15 | In-memory bounded storage, no database | Zero cost, no setup, bounded memory; history is ephemeral | Persisted history needs a disk/DB (Render free disk is ephemeral anyway) |
| 16 | SSE for live metrics | One-way server push, auto-reconnect, works through proxies, trivial to implement | WebSocket is bidirectional (not needed); polling adds latency and load |
| 17 | `zod` strict schemas, unknown keys rejected, limits as a profile object | One validation point; limits enforced server-side; public/local share code | Hand-rolled validation is more code and easier to get wrong |
| 18 | Same Docker image for control plane and each service | One build, tiny compose file | Separate images per service is more realistic but multiplies build time |
| 19 | Static GitHub Pages build replays real recorded results | Recruiters can explore with no backend, never presented as live | A client-side simulator would be fabricated data |
| 20 | Recharts + React Flow | Declarative charts and an interactive graph without writing a renderer | D3 directly: more control, more code |
| 21 | Hash routing | Works on GitHub Pages with no server rewrites | History API routing needs rewrite rules |
| 22 | Public profile scales rates and capacities x0.25 | The free instance has a fraction of a CPU; keeps dynamics (overload happens) at low absolute load | Running local-scale load on free hosting would measure the host, not the mechanisms |
| 23 | Generation-stamped circuit-breaker permits | A late outcome from an earlier breaker generation (slow probe, long closed-state call) must not close, re-open or poison the current window; a monotonically increasing generation makes staleness a single integer comparison | Checking only the current state (the first implementation) is simpler but is wrong across cycles; per-call timestamps would also work but need clock comparisons |
| 24 | Capability tokens for cancelling public experiments; operator token for global reset/restart | Isolates visitors without accounts or paid auth: 24 random bytes returned once, stored server-side only as a SHA-256 hash, constant-time compare; global operations are simply unavailable to visitors | Cookie sessions or OAuth need more machinery and (for OAuth) external services; leaving endpoints open lets any visitor disrupt others |
