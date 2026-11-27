# Interview guide for ResilienceLab

Companion to `docs/CODE_WALKTHROUGH.md` (which maps the code). This file is about being able to talk about the project honestly and technically.

---

## 0. Read this first

**This project was built with AI assistance (Claude Code).** The code is complete and tested, but a guide cannot make you understand it. In an interview you will be asked to explain a function, justify a number, or change something live. If you cannot, the guide will not save you, and "the AI wrote it" is not an answer. Say plainly that you used AI tools, then show that you understand and can modify the result. That combination is credible; a polished explanation you cannot back up is not.

How to use this guide:

1. Read the code before the answers. Questions below name files and functions so you can open them while you read.
2. Treat every spoken script as a starting point. Rewrite it in your own words; if a sentence does not sound like you, you will stumble on the follow-up.
3. Every answer says WHY and names the trade-off. Interviewers probe the alternative ("why not X?"), so for each design choice know what X was.
4. Never quote benchmark numbers from memory. Open `README.md` ("Benchmark results") and `benchmarks/results/*.json` and read them during preparation. If you are asked for a number, say where it comes from and the conditions (single host, loopback, shared CPU).
5. Know the limitations (section 5) as well as the features. Volunteering them is a strength.

Study order (details in section 10): (1) `shared/types.ts` + `shared/scenarios.ts`; (2) `resilience/*` with their unit tests; (3) `services/*` and `faults/faultEngine.ts`; (4) `control/orchestrator.ts`, `loadGenerator.ts`, `metrics.ts`; (5) `comparison.ts`, `validation.ts`, `api.ts`, `serviceManager.ts`; (6) web UI, tests, deployment files; (7) exercises and mock questions.

---

## 1. Spoken introductions (starting points: put them in your own words)

### 1.1 Thirty seconds

"ResilienceLab is a chaos-engineering and resilience evaluation platform in TypeScript that I developed with an AI coding assistant, Claude Code, and then reviewed and tested. It runs a small microservice system, a gateway, catalog, order and payment service, as separate processes, injects real faults such as errors, latency, hung requests and a process kill, and measures what happens with and without protection mechanisms: timeouts, retries with backoff and jitter, circuit breakers, bulkheads, rate limiting and graceful degradation. I implemented those mechanisms myself instead of using a library so I could understand and test them, and I was careful about measurement: open-loop load, separate latency for successes and failures, and a rejected request never counts as a success."

### 1.2 Two minutes

"The problem: it is easy to say 'add a circuit breaker', harder to show what it buys and what it costs. ResilienceLab makes that measurable.

There are four services over real HTTP. Each has a finite worker pool, so a slow dependency really ties up capacity and the slowness propagates upstream. A control plane starts them as child processes (or talks to Docker containers), and an orchestrator runs experiments in three phases: baseline, fault, recovery. For each scenario, for example payment outage or cascading timeouts, it runs the same load against an unprotected and a protected configuration with the same seed, alternating which goes first across repeats.

The load generator is open-loop, so it keeps sending at the scheduled rate even when the system slows down; that avoids coordinated omission. Each request is classified into six outcomes: success, degraded, failed, timeout, rate limited, rejected. Success latency is reported separately from failure latency, otherwise a fast rejection would make the protected system look faster. The comparison engine takes medians over repeats and only declares a difference when ranges do not overlap.

Honest limits: single host, loopback network, simulated service behaviour, and the load generator shares CPU with the services. So the results compare configurations to each other; they are not production numbers. There are unit tests with injected clocks, integration tests against real processes, Playwright tests, and a CI pipeline."

### 1.3 Five-minute architecture walkthrough

Use `docs/CODE_WALKTHROUGH.md` sections 1, 2, 4 and 5 as your notes. A possible structure:

1. **Shape (45 s).** "Two planes. The data plane is four Express services: gateway -> catalog and order; order -> catalog and payment. The control plane is one Node process: REST + SSE API, a `ServiceManager` that spawns and kills the services, an `Orchestrator` that runs experiments, a load generator and a metrics collector."
2. **One request (90 s).** "A POST /api/orders arrives at the gateway. `ServiceBase.serve` first applies the optional token bucket, then takes a slot from a bounded `WorkPool`, then runs the fault engine. `GatewayService.postOrder` calls order through a `ResilientClient`: bulkhead, then breaker, then a timed attempt, then the retry decision. Order checks its idempotency store, reads the price from catalog, charges payment with a derived idempotency key, and on payment failure can answer 202 with a deferred payment. Every degraded answer carries an `x-degraded` header so the metrics can tell it is not a full success."
3. **An experiment (60 s).** "`Orchestrator.executeRun` resets all services with a seed, warms up with 20 unmeasured requests, resets again, then runs the three phases. At the start of the fault phase it calls each service's authenticated admin API, or SIGKILLs the payment process. Every 500 ms it streams a tick over SSE and polls breaker transitions. At the end it computes per-phase statistics, a 0.5 s timeline, recovery time and a comparison."
4. **Measurement choices (60 s).** "Open-loop load with a cap on in-flight requests and reported drops; nearest-rank percentiles on raw samples; strict success versus availability; recovery defined as two consecutive 1 s windows at 90% of the baseline success rate."
5. **Operations and limits (45 s).** "One image can run as a control plane with child-process services (the free public deployment, with scaled-down limits), or as Docker Compose with one container per service. Limits are enforced server-side with strict schemas. Known limits: single host, no deadline propagation, in-memory state."

---

## 2. Forty technical questions

Each answer is grounded in this repository. Quotable constants come from code.

### Resilience mechanisms

**Q1. Explain the circuit breaker states. Why is there a half-open state?**
`CircuitBreaker` (`resilience/circuitBreaker.ts`) has `closed` (calls flow, outcomes go into a ring buffer), `open` (calls rejected immediately for `openMs`) and `half_open`. In closed it opens when the ring has at least `minimumCalls` outcomes and the failure rate is `>= failureRateThreshold`. After `openMs` the next `tryAcquire` moves it to `half_open`, where at most `halfOpenMaxCalls` concurrent probes are admitted; `halfOpenSuccessThreshold` successes close it (and clear the window), a single probe failure reopens it and restarts the timer. Half-open exists because without it you must choose between never retrying (the dependency recovers but you never find out) and reopening fully (a recovering dependency gets hit by the whole load and falls over again). Probes test recovery with a trickle of traffic. The cost is visible in the project: a protected run can recover later than an unprotected one because the breaker keeps rejecting until the open window ends and probes succeed. `buildComparison` calls this out as a trade-off.

**Q2. Why a count-based sliding window for the breaker? What are the alternatives?**
The ring buffer holds the last `windowSize` outcomes, so memory is O(windowSize), every operation is O(1), and "20 calls" has a clear meaning. `minimumCalls` stops one failure out of one call from tripping it. Weakness: the window is measured in calls, not time. At low traffic old failures can linger for a long time, and at very high traffic the window covers only a few milliseconds. A time-based window (buckets per second, as Resilience4j offers) adapts to traffic rate but needs bucket rotation and handles low-traffic periods differently. A slow-call-rate trigger and a consecutive-failure trigger are other common choices. Exercise 2 in section 9 asks you to implement the time-based variant.

**Q3. Token bucket vs leaky bucket vs fixed window vs sliding window. Why a token bucket?**
`TokenBucket` keeps `tokens` and a last-refill timestamp; each `tryRemove` first adds `elapsed * refillPerSec` (capped at `capacity`), then takes tokens if available. That allows bursts up to `capacity` and a sustained rate of `refillPerSec`, in O(1) time and space with no timers. A leaky bucket as a meter is mathematically equivalent; as a queue it smooths output to a constant rate, which adds latency and a queue. A fixed window counter is simplest but allows up to 2x the limit across a window boundary. A sliding window log is exact but costs O(requests) memory; a sliding window counter approximates it cheaply. Here a burst allowance is the point: the gateway limiter in `traffic-surge` is configured with a rate and a burst, and the same class protects the experiment API per client (`ClientLimiter` in `api.ts`, capacity `startsPerMinute`, refill `startsPerMinute/60` per second). Limitation: the gateway limiter is global, not per client.

**Q4. Why add jitter to backoff?**
Exponential backoff alone makes all clients that failed together retry together at 50 ms, 100 ms, 200 ms, creating synchronised waves that hit a recovering service. `backoffDelayMs` implements full jitter: a uniform random value in `[0, min(capMs, baseMs * 2^retryIndex)]`, as in the AWS Architecture Blog post it cites. That spreads retries over the interval and lowers peak load, at the price of some retries being very short. `jitter: 'none'` exists on purpose: the `retry-amplification` scenario's naive side uses `baseMs: 0` and no jitter to show the worst case. The randomness comes from a seeded `Rng`, so tests are deterministic (`backoff.test.ts`).

**Q5. What is retry amplification? How do retry budgets help?**
If each layer retries, load multiplies. In the `retry-amplification` unprotected configuration, `retryAtGatewayOrder` is true and `maxRetries` is 4 at both gateway->order and order->payment, so one client order can in the worst case produce 5 x 5 = 25 payment attempts (when every attempt fails; the real factor depends on the failure rate). Retrying a service that is failing because it is overloaded makes the overload worse. `RetryBudget` (`backoff.ts`) bounds this: each call deposits `ratio` tokens (cap 50, start at 5) and each retry withdraws 1, so retries are limited to roughly `ratio` of traffic regardless of how many attempts fail; this is the Envoy/Finagle idea. The project measures it as `paymentAmplification = payment requests received / order requests issued`. Other mitigations: retry at one layer only, circuit breakers, and deadlines so abandoned work is not retried. Note the budget is per `ResilientClient`, not global.

**Q6. Why is retrying a POST unsafe, and how do idempotency keys fix it?**
A timeout does not tell you whether the server did the work. If the charge committed but the response was lost or slow, a blind retry charges twice. HTTP defines GET/HEAD/PUT/DELETE/OPTIONS as idempotent, and `isRetryEligible` allows only those, or any request carrying an idempotency key. With a key, the server stores the first result per key and returns it on replays: `PaymentService` checks `store.get(key)` and commits in the same synchronous block, and `OrderService` does the same for orders. Order derives `pay_${key}` for payment so each layer has its own key. Tests: `services.test.ts` (no double charge) and `resilience-live.test.ts` (flaky payment gives exactly one charge per successful order). Limits: stores are bounded LRUs, so a key evicted after 5000 newer keys is no longer deduplicated; a real system needs durable, TTL-based storage and must also reject a key reused with a different body.

**Q7. Timeouts versus deadlines. What does this project do and not do?**
A timeout is a per-call limit; a deadline is an absolute point in time for the whole request that every hop respects. `ResilientClient.attempt` uses `AbortSignal.timeout(policy.timeoutMs)` per attempt, so with retries the total time for a call can be several timeouts plus backoff. The gateway->order timeout (`orderRouteTimeoutMs`) is set larger than leaf timeouts so it can cover order's own downstream work, but it is a static guess, not derived. There is no deadline propagation: when the gateway times out, the order service keeps working, and payment may still commit (the documented limitation, and why idempotency matters). Propagation (a header with the remaining budget that each hop uses to cap its own timeout and to cancel work) would waste less capacity under overload. Exercise 9 builds it.

**Q8. Bulkhead versus a thread pool. What is each in this project?**
Both limit concurrency, but they serve different purposes. `Bulkhead` (client-side, in `ResilientClient`) caps concurrent calls to one downstream, so a slow dependency cannot consume every call slot of the caller; excess calls are rejected immediately (`maxQueue` is 0 in `buildResilienceConfig`) and shown as `bulkhead_full`. `WorkPool` is the server-side model of finite capacity: a service has `concurrency` slots plus a bounded queue, and a request holds a slot for its whole lifetime, including its downstream calls, which imitates a blocking thread-per-request server. Node itself has one event loop thread, so the pool is a semaphore that models threads, not real threads. Isolation is per downstream: in `cascading-timeouts` the bulkhead on gateway->order stops slow orders from using all gateway slots needed by catalog reads (tested in `resilience-live.test.ts`).

**Q9. What is head-of-line blocking and where does it show up?**
When requests share a FIFO queue or slot pool, slow requests delay fast ones queued behind them. In `WorkPool` a latency fault holds a slot for hundreds of milliseconds, so with catalog's 4 slots the queue fills and even healthy-cost requests wait or get `503 overloaded`; this is what the `catalog-latency` scenario shows. A cascading variant: slow payment calls hold order slots, which hold gateway slots, until unrelated catalog reads starve. Mitigations here are short timeouts (release slots sooner), bulkheads (cap one route's share), fast rejection, and fallbacks. At HTTP level a similar effect exists per connection in HTTP/1.1 (one request at a time per connection without pipelining), but the project's effect is the pool-level one.

**Q10. What are the trade-offs of graceful degradation?**
Two fallbacks exist, both only for non-4xx failures and both labelled. The gateway serves a stale catalog item from an LRU cache (`x-degraded: stale-cache`); the order service uses a cached price (`stale-price`) or accepts the order as `pending_payment` with 202 (`payment-deferred`). The user-visible service stays up, but the data may be stale, and deferred payment creates a debt: something must later charge and possibly cancel. The code only counts and acknowledges deferrals; there is no reconciliation worker. That is why metrics separate `availability` (success + degraded) from strict `successRate`, and why `buildComparison` warns when protected availability is higher only because of fallbacks. Fallbacks also hide failures from the caller and from alerting if you only watch error rates.

### Measurement

**Q11. What is coordinated omission? Open versus closed loop?**
A closed-loop generator (N workers each sending the next request after the previous response) slows its own send rate when the system slows, so it under-samples exactly the bad period and under-reports latency. `runLoad` is open-loop: for each 5 ms tick it computes how many requests are due from the schedule (`floor(elapsed * rps) - issued`) and issues them regardless of outstanding ones. To keep the generator itself from collapsing there is a cap, `maxInFlight`; requests above it are not sent and are counted as `clientDropped` and shown as a caveat, never silently ignored. Caveat to volunteer: dropped requests are still omitted from totals, and the generator shares CPU with the services, so heavy load can delay its own timers (the schedule catches up in bursts).

**Q12. How are percentiles defined here? Why not use the mean?**
`percentile` is nearest-rank: for `n` sorted values, p-th percentile is the value at index `ceil(p/100 * n) - 1`. It always returns an observed value and is exact on raw samples (bounded by `maxRequestsPerRun`). The mean hides the tail: a few 2-second timeouts barely move an average dominated by 20 ms successes, and a mixture of fast and slow populations has a mean that nobody experienced. Users feel tail latency, and fan-out amplifies it. Alternatives for unbounded streams: HdrHistogram or t-digest (approximate, constant memory). Percentiles from small samples are unstable, which is why `buildComparison` adds a caveat when the fault phase has fewer than 100 requests. Also: percentiles cannot be averaged across runs or machines; the code takes medians of per-run percentiles.

**Q13. Why is success latency kept separate from failure latency?**
`windowStats` builds four populations: success, degraded, failure (failed + timeout), rejected. If they were pooled, a protected system that fails fast (circuit open, 1 ms) would look faster than an unprotected one whose requests wait for a 5-second timeout, even though it served fewer users. P95 of successes answers "how fast are the requests that actually worked". Failure latency is still informative (it shows time wasted waiting on failures), so it is reported, not discarded. `metrics.test.ts` has "a rapidly rejected request never counts as success or improves success latency".

**Q14. Why must a rejected request not count as a success?**
Load shedding is a deliberate trade: reject some work to keep the rest healthy. If rejections counted as successes (or were excluded from the denominator), any system could look perfect by rejecting everything. `classify` maps 429 and `x-rejected-by: circuit_breaker|bulkhead` to `rate_limited`/`rejected`; `successRate = success/total` includes them in `total`; `goodputRps` counts only strict successes. The `traffic-surge` scenario text states the consequence: rate limiting protects admitted-request latency, but goodput may not improve.

**Q15. How is recovery time defined, and what is its resolution?**
`computeRecoveryTime`: threshold is 0.9 x the baseline success rate. Starting at the first 0.5 s bucket after the fault ends, find the first window pair where the 1 s window `[i, i+1]` and the next one `[i+1, i+2]` both contain at least one request and reach the threshold. The answer is `(i*500 - faultEndMs)/1000` seconds, so it is quantised to bucket starts (resolution 0.5-1 s). It returns 0 if the first window is already fine and `null` if it never recovers in the recovery phase. Two consecutive windows prevent one lucky bucket from counting (`metrics.test.ts`). Limits: it is success-rate based, not latency or queue-drain based; buckets are keyed by request issue time, so a request issued just after the fault cleared may still fail because of work queued before; the baseline can itself be noisy. (Note: the text in `METRIC_DEFINITIONS` says "two consecutive 500 ms windows" while the code uses overlapping 1 s windows; know the code is the authority.)

**Q16. How do seeded random numbers help reproducibility, and where do they stop helping?**
Seeds drive the request mix and item skew (`runLoad`'s `mulberry32(seed)`), fault draws (`FaultEngine` seeded in `/admin/reset` with `deriveSeed(seed, serviceName)`), and backoff jitter (`setRng(mulberry32(deriveSeed(seed, 'order.payment')))`). Both configurations in a pair share a seed (`params.seed + repeat`), so they face the same request mix. What seeds do not control: OS scheduling, event-loop timing, garbage collection, the order in which concurrent requests reach a service (and so which request receives a given fault draw), and network stack behaviour. Therefore runs are statistically comparable, not bit-identical, which is why the project uses repeats and medians.

### Architecture and operations

**Q17. Why child processes (and optionally containers) instead of in-process fake services?**
The faults had to be real: `SIGKILL` produces actual connection resets and refusals, hung requests produce real socket timeouts, and finite pools produce real queueing. In-process stubs would make failure injection fake. `ProcessServiceManager` spawns `runService` per service with a heap cap and explicit environment; it needs no Docker, so it works on a free single-container host. `RemoteServiceManager` talks to separate containers in Docker Compose, giving separate namespaces, cgroup memory limits, restart policy and network isolation. Both implement the abstract `ServiceManager`. Trade-off: process mode shares one kernel scheduler and CPU, so contention distorts measurements; containers help isolation but on one host they still share CPU unless limits are set (compose sets memory, not CPU limits).

**Q18. Service registration versus service discovery. What does the project actually do?**
On boot each service POSTs `/internal/register` (token-protected, URL format validated, retried up to 20 times with growing delay) and the control plane stores it in `registry`. That is registration. Real discovery means clients resolve a name to live instances, with health-based removal and expiry (Consul, etcd, Kubernetes DNS/Endpoints, Eureka). Here, addresses come from static configuration: `ProcessServiceManager` allocates ports and passes `CATALOG_URL` etc. via environment, and the compose file uses fixed DNS names. The registry only supplies `pid`/`startedAt` to the health view. Be honest: this is registration plus static configuration, which is adequate for four single-instance services.

**Q19. How deep should a health check be? What is gray failure?**
`/health` in `ServiceBase` is shallow on purpose: it is registered outside the pool and fault path, so a service with 100% injected errors or huge latency still answers "ok". A gray failure is a component that passes its health check but fails real requests. Here breakers, which observe actual traffic, detect it, not health checks. A deep check (calling dependencies) detects more but risks cascades: if the gateway's check included payment, a load balancer would pull every gateway out of rotation when payment alone failed. Common practice separates liveness (restart me), readiness (route to me) and dependency health (observability only). `ServiceManager.pollOne` uses `/health` with an 800 ms timeout plus `/admin/state` for pool and breaker data.

**Q20. Why does CPU contention affect measurements, and how does the Node event loop come into it?**
Each service and the control plane is a single-threaded event loop. The load generator runs inside the control-plane process with the orchestrator, its tick timer and SSE broadcasts, while four service processes and the OS share the same cores. When CPU is scarce, timers fire late, the generator's 5 ms scheduling loop falls behind and bursts to catch up, responses are processed late, and `performance.now()` deltas include that delay: latency reflects the load generator's scheduling, not just the service. GC pauses add noise. The project exposes saturation through `clientDropped` and peak concurrency, warms up before measuring, and states the limitation; better would be a separate generator process or host and recording CPU utilisation during the run (not recorded today). The public deployment has a fraction of a CPU, hence the 0.25 `loadScale`.

**Q21. HTTP keep-alive and connection pooling: why do they matter here?**
Node's `fetch` (undici) keeps idle connections per origin and reuses them, avoiding a TCP handshake per request. `warmup()` sends 20 unmeasured requests so connections and the JIT are warm, and the comment on the second `resetAll` says it "keeps warm connections". `runService` sets `server.keepAliveTimeout = 30_000`; Node's default is 5 s, and the usual reason to lengthen it is to avoid the race where a server closes an idle connection just as a client reuses it, which shows up as spurious connection resets. Pool limits also interact with bulkheads: the real concurrency to a downstream is bounded by both. Be ready to say the exact undici pool settings are defaults, not tuned.

**Q22. Connection refused vs timeout vs reset: what does each tell you, and how does the code see them?**
Refused: nothing is listening (a killed process); the kernel answers a SYN with RST immediately, so failure is fast. Reset: an established connection is torn down (peer died or aborted; a pooled keep-alive connection to a killed process hits this). Timeout: the peer accepts or is silent and never answers (the `hang` fault, a long latency fault, or a full accept backlog); you only learn after your timeout. In `ResilientClient.attempt`, `TimeoutError`/`AbortError` become `kind: 'timeout'` (504) and every other thrown error becomes `kind: 'connect'` (502); both are retryable and both count as breaker failures. The code does not distinguish refused from reset (a possible improvement). The `crash-recovery` scenario produces fast connect errors, the `cascading-timeouts` scenario slow timeouts, which is why they behave so differently under a breaker.

**Q23. SSE vs WebSocket vs polling for live metrics?**
Data flows one way (server -> browser): ticks, events, health. SSE (`GET /api/stream`, `EventSource`) is plain HTTP, auto-reconnects, works through proxies (`x-accel-buffering: no`, a 15 s comment heartbeat) and needs no protocol library. WebSocket is bidirectional and worth it for chat or collaboration, which this does not need; it has more moving parts (upgrade, framing, heartbeat). Polling is simplest but adds latency and request load. `LiveBackend.subscribe` closes and reopens the `EventSource` itself with a 2 s delay and reports `lost`/`open` so the UI can show a banner (tested in `live.app.spec.ts`). Server protection: `maxSseClients` and cleanup on `close`. HTTP/1.1 limits browsers to about six connections per origin, one of which the stream occupies.

**Q24. Why in-memory storage, and what changes at scale?**
It costs nothing, needs no setup and is bounded: `ExperimentStore` keeps the newest `maxStoredExperiments` (30 local, 10 public, never evicting a running one), and idempotency/price caches are LRUs. Downsides: everything is lost on restart, and nothing can be shared across instances. At scale: results go into a database or object storage; idempotency keys need a shared, durable store with an atomic "claim key" operation (unique constraint, Redis `SET NX`) and a TTL instead of LRU count; SSE fan-out needs pub/sub; rate limits need shared state (Q25). Persistence on the free host would not help anyway, since its disk is ephemeral.

**Q25. How would you scale this to many nodes?**
Two different questions: scaling the evaluated system and scaling the platform. For the platform: distributed load generation (multiple generators with synchronised start; merge raw samples or histograms, never average percentiles), a job queue so workers pick experiments, results in a database. For the system: circuit breakers are local per process now. Local state is simple, has no dependency and fails independently, but each instance learns about an outage separately; shared breaker state (Redis) converges faster but adds latency and a new single point of failure; a service mesh like Envoy does outlier detection and breaking at the proxy with its own retry budgets. Rate limiting across nodes: central Redis token bucket with a Lua script, or local limits with a divided budget. Deferred payments: a durable queue plus outbox pattern and a reconciliation consumer.

**Q26. CAP and consistency: how does the deferred-payment fallback fit?**
Accepting an order as `pending_payment` when payment is unavailable chooses availability over immediate consistency: the order exists before the charge is confirmed. Consequences: the order and payment systems are temporarily inconsistent, and a compensating process (retry the charge, or cancel and notify) must make them converge; that is eventual consistency, a saga-style pattern. The price used may also be stale (`stale-price`). Be precise about CAP: it concerns behaviour during a network partition between replicas; this project has single instances, so strictly CAP is not exercised, but the availability-versus-consistency trade-off in the business logic is the same shape. If the idempotency stores were replicated, you would need them consistent for key claims, otherwise two replicas could both commit a charge for one key.

**Q27. What is your testing strategy?**
Layers by cost and confidence. Unit tests (`test/unit`, 8 files) cover each algorithm in isolation with fakes: `CircuitBreaker` and `TokenBucket` with an injected clock, `ResilientClient` with a scripted `fetchImpl`, metrics with hand-built samples. Integration tests (`test/integration`) start real child-process services and the real control plane, then assert on counters read from the admin API (for example, exact `1 + maxRetries` requests at payment, exactly one committed charge per successful order, metric bookkeeping sums). Playwright e2e runs the production build in a real browser against the real backend and also checks downloads, validation errors and cancel. CI also runs a one-scenario benchmark smoke and a compose smoke test. Gaps: no property-based tests, no load/soak tests, no web unit tests, and timing assertions in integration tests use generous bounds and could be flaky on slow machines.

**Q28. How do you test time-dependent code deterministically?**
Inject the dependency. `CircuitBreaker(cfg, clock)` and `TokenBucket({clock})` take a `Clock = () => number`; tests pass `() => now` and advance `now` by assignment, so "after 1000 ms the breaker half-opens" runs in microseconds with no sleeping (`circuitBreaker.test.ts`, `tokenBucket.test.ts`). Randomness is injected the same way (`Rng`), so jitter and faults are reproducible. `ResilientClient` takes `fetchImpl`. Code that really needs the timer (backoff sleeps, `AbortSignal.timeout`) is tested with real short delays and loose bounds (`resilientClient.test.ts`). The alternative is fake timers (`vi.useFakeTimers`); injection avoids global state and makes the dependency explicit in the API.

### Security and delivery

**Q29. Walk through the security design: admin token, schemas, SSRF.**
The fault-injection API is the dangerous surface. It is behind `x-lab-token` compared with `timingSafeEqual` after a length check (`ServiceBase.authorized`); services bind to loopback in process mode and sit on an `internal: true` network in compose with no published port; the token is random at boot (process mode) or required (compose). All inputs go through strict zod schemas (`.strict()` rejects unknown keys; ranges from the `LimitProfile`), including the service-side `faultSchema`, `poolSchema` and `resetSchema`. SSRF is prevented by design rather than by filtering: no request field contains a URL, host, port or command. `scenarioId` is an enum, targets are the four service URLs the manager allocated, and `/internal/register` validates name and URL format (and the registry is not even used for routing). Gaps: the control-plane API itself has no user authentication (it relies on limits, and the public profile is deliberately bounded), and the admin token is a shared secret, not per-service credentials.

**Q30. How are resources limited, and what is CSV formula injection?**
Limits live in `LimitProfile` (`shared/scenarios.ts`) and are enforced at several layers: duration, rps, total requests, in-flight cap, repeats and experiment length in `resolveExperiment`; one experiment at a time, memory guard (RSS) and a per-run watchdog in `Orchestrator`; per-client token bucket, SSE client cap and body-size limits in `api.ts`; heap caps per child. The memory guard measures only the control-plane process; children are bounded by V8 heap caps, not by RSS. CSV injection: a spreadsheet interprets a cell starting with `=`, `+`, `-` or `@` as a formula, so attacker-controlled text in an export could run formulas. `csvCell` prefixes such text with `'` and quotes cells containing commas, quotes or newlines. In this project every text column comes from fixed values (ids, labels, environment strings), so it is defence in depth; a stricter version would also cover leading tab/CR characters. On the public profile, cancelling an experiment additionally requires a per-experiment capability token (24 random bytes returned once, only its SHA-256 stored, compared in constant time), and global reset and manual restart need the operator token; the browser keeps its token in `localStorage`, so it is a bearer secret.

**Q31. Describe the CI/CD pipeline.**
`.github/workflows/ci.yml` has two jobs. `verify`: `npm ci`, lint, typecheck, unit tests, integration tests with real child processes, build, static build, Playwright (Chromium) against the production build, and a quick one-scenario benchmark smoke (explicitly not the recorded results). `containers`: validate `docker-compose.yml`, build the image, `docker compose up`, wait for all services up through `/api/topology`, run a short experiment through the API, and require a completed experiment. `pages.yml` builds the static (recorded-results) UI and deploys to GitHub Pages on pushes to `main`. `render.yaml` has `autoDeploy: true`; whether Render waits for CI is a dashboard setting that the file does not express, so check it. Missing: dependency/security scanning, image scanning, and a gate between CI and deploy.

**Q32. Docker versus plain processes: how is it deployed?**
One image runs everything. The multi-stage `Dockerfile` builds with dev dependencies, prunes them, and the runtime stage runs as user `node`. The control plane is the default `CMD`; compose overrides the command to `runService.js` with a `SERVICE` env var for each service. Compose mode (`SERVICE_MODE=remote`) hardens containers (`read_only`, `cap_drop: ALL`, `no-new-privileges`, memory limits, internal network) and relies on `restart: always` plus the crash-marker file for controlled downtime. The public deployment (`render.yaml`) uses process mode with `LAB_PROFILE=public` in a single free instance, so the four services are children of the control plane, all fighting for a fraction of a CPU. Trade-off: containers give isolation and a realistic deployment; processes give a free, simple host with real faults.

**Q33. What do you observe, and what is missing?**
Measured: client-observed outcomes and latency by phase and by request kind; a 0.5 s timeline; per-service counters (received, 2xx/4xx/5xx, injected faults, overload rejections, max in-flight, max queue depth); per-downstream client counters (attempts, retries, timeouts, connect errors, breaker and bulkhead rejections, retries denied by budget); breaker transitions with reason and timestamp; health transitions; and an event timeline over SSE. `x-attempts`/`x-retries` response headers act as a poor man's trace. Missing: distributed tracing (no trace/span ids or `traceparent`, so you cannot follow one request across hops), structured logs (children only keep the last 200 console lines in memory), server-side latency histograms, a Prometheus/OpenTelemetry export, CPU utilisation during runs, and alerting. If asked what you would add first: trace ids propagated in headers and CPU/event-loop-lag metrics for the experiment host.

**Q34. What would you do differently, and what are the known limitations?**
Limitations: single host over loopback, simulated service behaviour, shared CPU with the generator, no deadline propagation, in-memory state, bounded idempotency stores, shallow health checks, no reconciliation of deferred payments, scenario parameters tuned so effects are visible, and a heavily CPU-limited public deployment. I would change: run the generator outside the control plane; record CPU and event-loop lag; add deadline propagation; offer a time-based breaker window; use a proper statistical comparison (bootstrap confidence intervals or a rank test) instead of "ranges overlap"; add trace ids; persist history; distinguish refused from reset errors; and add a "commit then fail" fault so idempotency is tested against genuinely lost acknowledgements.

**Q35. How do you know the results are not fabricated?**
Several independent safeguards. The numbers come from the benchmark CLI (`server/src/cli/benchmark.ts`), which starts the real control plane and real processes and writes the full `ExperimentResult` JSON, including environment (CPU, Node version), seed, per-bucket timelines and the limitation list. The bookkeeping is asserted by tests: outcome counts sum to the total, phase totals sum to the total, timeline totals equal the total, and the gateway's `received` counter equals the number of requests the client issued (`experiments.test.ts`). The static GitHub Pages UI only replays the recorded JSON and says it is not live. The comparison text is generated from the numbers, including auto-generated caveats and "unexpected: protected delivered lower goodput" statements, so it does not cherry-pick. Anyone can rerun `npm run bench` and compare. What it does not prove: conclusions apply to these scenario parameters on that machine.

### Deeper design questions

**Q36. Why are some failures never retried, and what is `x-rejected-by` for?**
`isRetryableFailure` only retries `timeout`, `connect` and 5xx. 4xx is the caller's fault, so retrying cannot help. An open breaker or full bulkhead further downstream is deliberate shedding; retrying it immediately defeats the purpose and adds load. So downstream services mark such responses with `x-rejected-by: circuit_breaker|bulkhead` (`sendFailure` in `order.ts`), and `ResilientClient.attempt` converts them to `circuit_open`/`bulkhead_full` with `remote: true`, which is not retried but does count as a failure for the upstream breaker, so breakers can open up the call chain. The same header lets `classify` count the response as `rejected` instead of `failed` at the client. Idea to mention: Retry-After is set on gateway 429s but no client in the project honours it (exercise 6).

**Q37. Why this order of mechanisms in `ResilientClient`?**
Bulkhead outermost, then per attempt: breaker check, timed call, breaker record, retry decision. The bulkhead wraps the whole call including retries and backoff sleeps, because otherwise retries would create concurrency above the cap. The breaker is checked on every attempt so a breaker that opens mid-loop stops the remaining retries, and every attempt, not every call, is recorded in it; that makes retries trip the breaker faster (with 2 retries, roughly three failures per failed order). The budget is deposited once per call and withdrawn per retry. Timeout is per attempt. Alternatives (retry outside the breaker, as in some libraries) change failure accounting: you would count one failure per call instead of one per attempt. There is no single right order; the point is to know what each choice implies.

**Q38. How is the experiment designed to be fair, and how strong is the statistics?**
Same scenario, seed, load and phase plan for both configurations; services are reset with the seed before and after warm-up; in compare mode repeat `r` alternates which configuration runs first (`execute`), reducing order and warm-up bias; metrics are medians over repeats. `verdictFor` calls a difference only if the median difference exceeds a tolerance and (with more than one trial each) the min-max ranges do not overlap. That is a pragmatic rule, not a significance test: with 3 repeats a range is a weak estimate, and tolerances (`abs`, `rel` in `SPECS`) are chosen by hand. Single-trial results carry an explicit caveat. A stronger design would use more repeats, bootstrap confidence intervals or Mann-Whitney tests, and interleave configurations at request level if two live copies were available.

**Q39. Is there any concurrency risk in single-threaded JavaScript?**
Within one synchronous block there are no races, which the payment handler uses: `store.get(key)` and `store.set(key, ...)` have no `await` between them, so concurrent requests with one key cannot both commit. But across `await` points races return. `OrderService.createOrder` would have this problem (check `orders.get(key)`, await catalog and payment, then `orders.set`), so it keeps an `inFlightKeys` map of promises: a concurrent duplicate awaits the first attempt and then replays its stored result instead of racing it. If the first attempt failed, nothing is stored and the duplicate processes the order itself, which is safe because payment deduplicates with its own derived key. Across processes or replicas, in-process atomicity is gone: you need a database unique constraint or Redis `SET NX`, plus an "in progress" marker to return 409 for concurrent duplicates. Exercise 12 covers that.

**Q40. What is a metastable failure and how does this project relate?**
A metastable failure (Bronson et al., "Metastable Failures in Distributed Systems") is a state where a sustaining feedback loop, often retries, keeps the system overloaded after the original trigger is gone. The `retry-amplification` scenario sets payment capacity so that stacked, un-backed-off retries push load beyond it, and compares with bounded retries (2 retries, backoff, jitter, 20% budget). The metrics to read are `paymentAmplification`, fault-phase success rate and `recoveryTimeSec` (whether and how fast success returns after the fault is removed). I would not claim the project proves metastability; it demonstrates amplification and the effect of the mitigations under tuned parameters. Standard mitigations: retry budgets, load shedding, circuit breakers, deadlines so abandoned work is not retried, and capacity headroom.

### Likely follow-up probes for each question

Questions interviewers tend to ask after your first answer, with the pointer you need. Practise answering these before the main answer, because they separate understanding from recitation.

| Q | Likely follow-up | Where the answer is |
|---|---|---|
| 1 | What happens to calls already in flight when the breaker opens? What if a probe never returns? | In-flight calls finish and record normally, but their outcome only counts if the breaker is still in the generation in which the permit was issued: the generation advances on every transition and reset, and `recordSuccess`/`recordFailure` ignore permits from other generations (a slow probe from an earlier half-open cycle cannot close or re-open the current one). A probe cannot hang forever because every attempt has a timeout, and when the breaker moves on, its probe slots are reset anyway |
| 2 | Do 4xx responses count as breaker failures? | No. In `callWithRetries` only `timeout`, `connect`, `http_5xx` and `remote` rejections count; `http_4xx` is recorded as a success |
| 3 | How would you make the limiter per client or distributed? | Exercise 7; Redis Lua token bucket (Q25) |
| 4 | Is full jitter always best? | It minimises peak load but can produce very short delays; "equal jitter" (half fixed, half random) trades some spread for a guaranteed minimum wait |
| 5 | Why is the budget per client object and not global? | Simplicity: each downstream edge protects itself. A global budget would couple unrelated dependencies; Envoy budgets are per upstream cluster, which matches |
| 6 | Where could duplicates still occur? | Evicted keys (LRU 5000), key reuse with a different body, multi-instance stores without atomic claim (Q39) |
| 7 | How do you choose `orderRouteTimeoutMs`? | It must exceed the order service's worst case: attempts x leaf timeout plus backoff. In `PROTECTED_BASE`, 1200 ms against a 400 ms leaf timeout with 2 retries leaves no room for the worst case; that is a visible consequence of not having deadlines |
| 8 | Why `maxQueue = 0`? | Fail fast: queuing behind a slow dependency only adds latency. A small queue absorbs bursts but lengthens waits |
| 9 | How do you detect head-of-line blocking from the data? | Success latency rising for fast request types while the slow type holds slots; per-kind breakdown (`faultByKind`) and `maxQueueDepth` counters |
| 10 | When is a stale answer unacceptable? | Prices for payment, stock levels, anything with legal or financial consequences; degradation must be a business decision, not a technical default |
| 11 | What does the generator do when it falls behind its own schedule? | `due` is computed from elapsed time, so it issues the missed requests in a burst; `maxInFlight` bounds the burst; drops are counted |
| 12 | How would you merge percentiles from several load generators? | Merge raw samples or mergeable histograms (HdrHistogram); never average percentiles |
| 13 | Is excluding failures from latency ever misleading? | Yes if read alone; that is why failure and rejected latencies are still reported and success rate is next to it |
| 14 | Can a rejection ever be good? | Yes for protecting admitted requests; the project shows it separately as `rejectionRate` instead of hiding it |
| 15 | Why 90% of baseline and not 100%? | Baseline itself is below 100% sometimes and a strict 100% would be hit by single failures; the threshold is a convention, documented in `METRIC_DEFINITIONS` |
| 16 | Why is `deriveSeed` needed? | So each service/downstream has an independent stream; one shared stream would couple them and make results depend on call interleaving |
| 17 | Why not Kubernetes? | Needs a cluster and a paid host; a single free container cannot run it. Compose is the middle ground |
| 18 | How would you add leases? | Services re-register periodically; entries expire after a TTL; the manager removes expired ones; clients resolve at call time |
| 19 | Where in the code is health shallow? | `ServiceBase` constructor `/health` route registered before the pool and fault path |
| 20 | How would you measure event-loop lag? | `perf_hooks.monitorEventLoopDelay()` histogram, reported with each tick |
| 21 | What does `Connection: close` do to the results? | Every request would pay a TCP handshake and latency would rise; not used |
| 22 | Which scenario produces which error type? | `crash-recovery`: refused/reset (fast `connect`); `cascading-timeouts` and hang faults: timeouts |
| 23 | What does `EventSource` do when the server restarts? | The browser retries automatically; the code also closes and reopens on error with a 2 s delay to control the UI state |
| 24 | How would you make idempotency TTL-based? | Store `{result, expiresAt}`; purge lazily on access plus a periodic sweep, or use Redis `EXPIRE` |
| 25 | What breaks first if you run two gateway instances? | Per-instance rate limiter and breaker state, per-instance stale cache, and the orchestrator assumes one gateway URL |
| 26 | What is the compensating action for a deferred payment that later fails? | Cancel the order and notify the user, or hold stock for a limited time; none is implemented |
| 27 | What would you test next? | Property-based tests for the breaker invariants (`failures` equals the count of `true` in the ring), and a soak test for leaks |
| 28 | Why not `vi.useFakeTimers`? | Possible; injection avoids global patching and shows the dependency in the type signature |
| 29 | Is the admin token per service? | No, one shared token; per-service credentials or mTLS would be the upgrade |
| 30 | What if `maxRssMb` triggers mid-run? | The run is aborted with `memoryAbort`, recorded as `failed`, cleanup still runs |
| 31 | How would you stop a bad deploy? | Gate Render deploys on CI, add health-based rollback, run the compose smoke test against the built image |
| 32 | Why `read_only` containers? | Limits what a compromised process can write; the crash marker lives in a dedicated volume for that reason |
| 33 | How would you find which hop is slow? | Propagate a trace id and record spans per hop (OpenTelemetry) |
| 34 | Which limitation hurts the results most? | Shared CPU: it can distort latency; compare runs only within the same machine state |
| 35 | Could the generator cheat? | It only observes responses; the gateway counter equals issued requests (test); results include raw timelines |
| 36 | Why does a remote breaker rejection count as a failure upstream? | The upstream callee is effectively unavailable for that call; opening the upstream breaker stops useless calls sooner |
| 37 | Where would a rate limiter go in this chain? | Before the pool (`preAdmission`), because rejecting costs nothing; after the pool it would already hold a slot |
| 38 | Why alternate order across repeats? | Cancels systematic effects such as the second run benefiting from a warmed machine |
| 39 | Is `LruCache.get` safe across concurrent requests? | Yes within one process: each call is synchronous |
| 40 | What would convince you a system is metastable? | A sustained high failure rate after the trigger is removed, which only goes away when load is shed; the recovery phase would show it as `null` recovery time |

---

## 3. Concept sections

### 3.1 Data structures and algorithms used here

| Concept | Where | Notes |
|---|---|---|
| Ring buffer (circular array) | `CircuitBreaker.push` (`ring`, `ringPos`, `ringCount`, `failures`) | Overwrites the oldest outcome; keeps a running failure count so the rate is O(1). Resetting the window on close is O(1) too: it zeroes `ringPos`/`ringCount`/`failures` instead of refilling the array, which is safe because slots are only read when the window is full. Know how `ringPos = (ringPos + 1) % windowSize` works and why the count is decremented when the overwritten slot held a failure |
| LRU cache on `Map` insertion order | `LruCache` | JS `Map` iterates in insertion order. `get` = delete + set (moves to newest), eviction removes `map.keys().next()` (oldest). Average O(1). Used for idempotency stores, price/stale caches, per-client rate limiters |
| FIFO queue + counting semaphore | `Bulkhead`, `WorkPool` | `active < max` -> admit, else queue (array of waiters) or reject. Release hands the slot directly to the next waiter. `Array.shift` is O(n) worst case, and timeout removal (`indexOf` + `splice`) is O(n); fine for the small bounded queues here (the built-in scenarios use no bulkhead queue at all), a deque or ring buffer would give strict O(1) |
| Sorting for percentiles | `latencyStats`, `drainInterval`, `timeline` | Copy and `sort((a,b)=>a-b)` O(n log n), then nearest-rank is O(1). Always pass a comparator: default `sort` is lexicographic |
| Sliding window | Breaker (count-based); recovery detection (two 1 s windows over 0.5 s buckets) | Know the difference between count-based and time-based windows |
| Token bucket arithmetic | `TokenBucket`, `ClientLimiter` | `tokens = min(cap, tokens + dt * rate)`. Example: capacity 40, rate 200/s, arrivals 320/s: net drain 120/s, the bucket empties in 40/120 ~ 0.33 s, then admission settles near 200/s. `ClientLimiter` with 30/min: capacity 30, refill 0.5/s, so a burst of 30 then one start every 2 s |
| Timers and scheduling | `setTimeout`/`setInterval` everywhere; `runLoad` 5 ms loop; tick timer 500 ms; bulkhead queue timeout; `AbortSignal.timeout` | Node keeps timers in an internal priority structure ordered by expiry; timer delays are lower bounds, not guarantees. Know why `hang()` registers a timer and clears it on release (no leaks) |
| Hash set / map | `FaultEngine.hung` (Set of release callbacks), `runLoad` `pending` (Set of promises), `Map` for in-flight-by-bucket | O(1) add/delete |
| Seeded PRNG | `mulberry32`, `deriveSeed` | 32-bit state, integer mixing; fast, not cryptographic. Know that `deriveSeed` makes streams independent per label |
| Median and range | `summarize` in `comparison.ts` | Sort copy, middle element (or mean of middle two) |

### 3.2 Complexity of the important functions

n = samples or entries as stated; W = windowSize; B = number of 0.5 s buckets; R = runs; M = metrics.

| Function | Time | Space | Comment |
|---|---|---|---|
| `CircuitBreaker.tryAcquire/recordSuccess/recordFailure/push/transition/reset` | O(1) | O(W) total | Fixed array; generation check is one integer comparison; window reset does not refill the array |
| `TokenBucket.tryRemove` / `available` | O(1) | O(1) | Lazy refill |
| `Bulkhead.acquire` (immediate / reject) | O(1) | O(1) | |
| `Bulkhead.acquire` queued timeout path | O(q) | O(q) | `indexOf` + `splice` in the timer; q = queue length |
| `Bulkhead` release / `WorkPool.release` | O(1) typical, O(q) worst | O(q) | `Array.shift` |
| `LruCache.get/set` | O(1) average | O(max entries) | |
| `backoffDelayMs`, `RetryBudget.*`, `isRetry*` | O(1) | O(1) | |
| `ResilientClient.call` | O(attempts) overhead + network | O(1) | Each attempt O(1) bookkeeping |
| `FaultEngine.decide` | O(1) | O(1) | |
| `FaultEngine.releaseHung` / `clear` | O(h) | O(h) | h = hung requests |
| `percentile` (sorted input) | O(1) | O(1) | |
| `latencyStats(values)` | O(n log n) | O(n) | Copy + sort |
| `windowStats(samples)` | O(n log n) | O(n) | One pass, then sort per latency population |
| `MetricsCollector.begin/end` | O(1) | O(1) per sample | `samples` bounded by `maxRequestsPerRun` |
| `MetricsCollector.drainInterval` | O(k log k) | O(k) | k = successes in the 500 ms interval |
| `MetricsCollector.timeline()` | O(n + B log n) overall | O(n + B) | Bucket the samples then sort each bucket's successes |
| `phaseStats` / `faultByKind` / `overallStats` | O(n log n) | O(n) | Each filters then calls `windowStats` |
| `computeRecoveryTime` | O(B) | O(1) | Linear scan, constant work per window |
| `buildComparison` | O(M * R log R) | O(M * R) | Tiny inputs: R <= 10 |
| `runLoad` | O(total requests) + 5 ms polling | O(maxInFlight) | `pending` set bounded by the in-flight cap |
| `mulberry32()` / `deriveSeed(label)` | O(1) / O(len) | O(1) | |
| `resolveExperiment` | O(size of request) | O(1) | zod parse + `scaleScenario` JSON clone |
| `ExperimentStore.add` eviction | O(size) | O(size) | Spread + `find` over at most 30 entries |
| `toCsv` | O(R * (phases + B)) | O(output) | Builds the whole string in memory |
| `ClientLimiter.allow` | O(1) | O(500 buckets) | |

### 3.3 Operating-system concepts

- **Processes vs threads.** Each service is a separate OS process (own address space, own V8 heap, own event loop, own PID). A crash in one cannot corrupt another, which is why `SIGKILL` is a clean fault. Threads share an address space; Node has `worker_threads` but this project does not use them. The `WorkPool` models a thread pool without using threads.
- **Signals.** `SIGTERM` can be caught: `runService` handles it (releases hung requests, `server.close`, `closeAllConnections`, hard exit after 1.5 s). `SIGKILL` cannot be caught, blocked or cleaned up after, which is what makes `ProcessServiceManager.crash` a real crash. `process.exit(137)` in `defaultCrash` mimics the shell convention 128 + 9 but is an exit code, not a signal. `ProcessServiceManager.stop` sends `SIGTERM` then `SIGKILL` after 2.5 s.
- **Event loop.** One thread runs JavaScript; I/O is handed to the OS (epoll on Linux) and callbacks run when ready. A synchronous busy loop or long GC pause delays every timer and response in that process. CPU-bound work in the control plane (sorting samples, JSON serialisation of results) competes with the load generator.
- **Scheduling and CPU contention.** The kernel time-slices runnable processes across cores. Five Node processes plus the load generator on a few cores means a process may wait for a time slice, lengthening latencies without any "fault". The public free instance has a fraction of a CPU, hence `loadScale = 0.25`.
- **File descriptors and sockets.** Every connection, listening socket and pipe is a file descriptor; each child's stdout/stderr are pipes read by `spawnService`. Leaking sockets (for example hung requests never released) eventually exhausts descriptors, which is why `FaultEngine.hung` is tracked and `clear()` releases everything.
- **Memory limits and RSS.** RSS is the physical memory a process holds. `--max-old-space-size` caps only the V8 old-generation heap, not total RSS (buffers, native memory). The control plane checks its own RSS plus its child processes' RSS (from `/proc`, Linux) against `maxRssMb`; containers add a hard cgroup `mem_limit` that kills the process (OOM) if exceeded.
- **Process supervision.** `ProcessServiceManager` is a tiny supervisor: restart with growing delay, give up after repeated fast failures, distinguish planned from unplanned exit. Docker's `restart: always` plays that role in compose mode.

### 3.4 Computer-networking concepts

- **HTTP/1.1 keep-alive.** Reuse of a TCP connection for several requests; one request in flight per connection unless pipelining. Pool size and idle timeouts interact with servers' `keepAliveTimeout` (Q21).
- **Status code semantics used here.** `429` rate limited by the gateway (with `Retry-After`); `502` bad gateway: upstream connection failed or returned an error (`sendFailure` for `connect` and 5xx); `503` unavailable: overloaded pool, open breaker, full bulkhead, injected error; `504` gateway timeout: our deadline to the upstream expired. `x-rejected-by` distinguishes deliberate shedding from real failures; `classify` depends on it.
- **Loopback.** All traffic uses `127.0.0.1` (or the compose bridge): effectively zero latency and no loss, no bandwidth limit, and no MTU or congestion effects, so absolute latencies are not representative.
- **TCP connect failure modes.** Refused (RST, fast), reset (established connection aborted), timeout (no answer) (Q22). Listen backlog can fill if the application stops accepting.
- **Layers of timeouts.** Connect timeout, per-attempt request timeout (`timeoutMs`), overall call budget across retries (implicit: attempts x timeout + backoff), route-level timeout (`orderRouteTimeoutMs`), client timeout (`clientTimeoutMs`), server keep-alive timeout, SSE heartbeat, watchdog for a whole run. A request needs each outer timeout to exceed the inner ones plus retries, or the outer one fires first and the inner work becomes orphaned.
- **Backpressure.** Signals that tell upstream to slow down: bounded queues (`WorkPool.queueLimit` -> 503), rate limits (429), the generator's `maxInFlight`. Unbounded queues instead convert overload into unbounded latency.

### 3.5 Distributed-systems concepts

- **Cascading failure.** A slow payment holds order slots, which hold gateway slots, until unrelated catalog reads fail (`cascading-timeouts`). Remedies: timeouts, bulkheads, breakers, shedding.
- **Backpressure and load shedding.** Reject early and cheaply (`TokenBucket` before the pool; breaker open; bulkhead full) to keep latency for admitted work. The cost is rejected users, tracked as `rejectionRate`.
- **Retries and idempotency.** Retries turn transient failures into successes but add load and duplicate side effects; idempotency keys make retries safe for effects.
- **Partial failure.** Part of the system fails while the rest works, and callers cannot tell a slow service from a dead one. All of the resilience machinery assumes this.
- **Gray failure.** A component that is unhealthy for real traffic but healthy by its own checks (Q19).
- **Metastable failure.** Retry/queue feedback loops that persist after the trigger is removed (Q40).
- **At-least-once vs exactly-once effect.** Retries give at-least-once delivery of a request. True exactly-once delivery is not achievable over an unreliable network; the practical goal is an exactly-once effect by making duplicates harmless (idempotent receiver). This is what the idempotency stores do.
- **Timeouts are not failure detectors.** They only say "no answer in time"; the operation may still complete (a charge can commit after the client gave up).

### 3.6 Software-engineering principles visible in the code

- **Separation of concerns.** Algorithms in `resilience/` know nothing about Express; services in `services/` know nothing about experiments; `control/` knows nothing about algorithms except through `buildResilienceConfig`. `shared/types.ts` is the only contract with the UI.
- **Dependency injection of clocks, RNG and fetch.** `Clock`, `Rng`, `fetchImpl` parameters make time, randomness and the network replaceable in tests.
- **Fail fast and validate at the boundary.** Constructors throw `RangeError` on invalid config; zod schemas reject unknown fields before anything starts; services return 400 on malformed input.
- **Defence in depth.** Token auth + loopback/internal network + strict schemas + no user-supplied targets + resource limits + container hardening.
- **Honest measurement.** Open-loop load, separate latency populations, strict success definition, reported drops, auto-generated caveats, recorded environment, limitations list in every result.
- **Make illegal states hard.** Discriminated unions (`Permit`, `StartResult`, `StreamEvent`), enums for outcomes, `null` instead of `NaN` for empty windows.
- **Bounded everything.** LRU caches, store sizes, log sizes, tick and event lists in the UI, request counts per run.

### 3.7 Worked traces to practise on

All numbers below are invented for hand tracing. They are NOT measurements from any run of this project.

**Breaker trace** (config of `circuitBreaker.test.ts`: window 10, minimumCalls 5, threshold 0.5, openMs 1000, halfOpenMaxCalls 2, halfOpenSuccessThreshold 2):

| Time (ms) | Event | State after | Why |
|---|---|---|---|
| 0 | 5 failing calls recorded | `open` (openedAt = 0) | after the 5th, `ringCount = 5 >= minimumCalls` and rate 100% >= 50% |
| 500 | `tryAcquire` | `open` | `maybeHalfOpen`: 500 < 1000, call rejected |
| 1000 | `tryAcquire` x3 | `half_open` | timer elapsed; first two admitted as probes, third rejected (`probesInFlight` = 2) |
| 1010 | probe 1 succeeds | `half_open` | `probeSuccesses` 1 < 2 |
| 1020 | probe 2 succeeds | `closed` | threshold reached; window cleared |
| (alt) 1010 | probe 1 fails | `open` (openedAt = 1010) | one failed probe reopens and restarts the timer |

Note on retries: every attempt is recorded, so with `maxRetries: 2` one failing call adds up to three failures, and the breaker above would trip after about two failing calls, not five.

**Token bucket trace** (gateway limiter in `traffic-surge`, protected: capacity 40, 200 tokens/s, arrivals 320/s): each arrival interval is 3.125 ms, which refills 0.625 tokens and consumes 1, a net loss of 0.375 per arrival. The 40-token bucket therefore empties after about 107 arrivals (about 0.33 s). After that, admission settles at the refill rate: 200 of 320 arrivals per second (62.5%) are admitted and 120 per second are answered with 429.

**Percentile trace.** Sorted latencies in ms: `[12, 13, 15, 15, 16, 18, 21, 25, 40, 300]`, n = 10. P50: rank `ceil(0.5*10) = 5` -> 16. P90: rank 9 -> 40. P95: rank `ceil(9.5) = 10` -> 300. Mean = 47.5, a number no request experienced. With n = 10, p95 and p99 are both the maximum; that is why small samples are unstable.

**Recovery trace** (baseline 6 s, fault 10 s, recovery 8 s, baseline success rate 1.0, so threshold 0.9; 20 requests per bucket). Fault ends at 16 s, so `startBucket = ceil(16000/500) = 32`. Invented successes per bucket 32..37: 4, 6, 15, 19, 20, 20.

| i | window `[i, i+1]` success/total | passes? |
|---|---|---|
| 32 | (4+6)/40 = 0.25 | no |
| 33 | (6+15)/40 = 0.525 | no |
| 34 | (15+19)/40 = 0.85 | no |
| 35 | (19+20)/40 = 0.975 | yes, and window 36 = 1.0 also passes |

Result: `(35*500 - 16000)/1000 = 1.5` seconds. A single good window would not be enough (`metrics.test.ts`).

**Idempotency under timeout-after-commit.** Payment has a 3 s latency fault, the order service's payment timeout is 300 ms, one retry is allowed, key `pay_K`. Attempt 1 times out at 300 ms, but the request is still sleeping inside payment. Attempt 2 starts after a short backoff, also sleeps. Whichever wakes first runs the handler, finds no key, commits and stores. The other wakes later, finds the key and returns the stored result with `x-idempotent-replay: true`. One charge, two attempts: this is the case the key exists for, and it works because check-and-commit has no `await` in between.

---

## 4. Reasons for the major decisions and the alternatives

| Decision | Why | Alternative and its trade-off |
|---|---|---|
| Implement breaker, backoff, token bucket, bulkhead from scratch | The goal is to understand and evaluate the algorithms; they are small, constant-time per decision, unit-testable with injected clocks, and measurements need hooks (counters, transitions) | `opossum` (breaker), `cockatiel` (policies), Polly-style libraries: far less code and battle-tested, but a black box and harder to instrument; in production use a library |
| Own load generator (`runLoad`) | It needs phase boundaries, fault timing, in-flight accounting, seeded mix, and streaming ticks inside one process; open-loop schedule is a few lines | k6 (`constant-arrival-rate` executor) or Locust: mature, accurate generator in a separate process (less CPU contention), rich reports; cost is integration complexity and a second tool to run on a free host. k6 is the better choice for serious load testing |
| In-app fault engine behind an authenticated admin API | No privileges, identical in process and container modes, seeded and resettable, works on a free host | Kubernetes + Chaos Mesh / Litmus, Toxiproxy, `tc netem`, Gremlin: network-level faults (loss, partition, bandwidth), pod kills; need a cluster or privileges |
| Real child processes, simulated service logic | Real kill and socket behaviour with free hosting; no database required | Real databases/brokers: realism, but cost, setup and a larger failure surface that is not the thing being measured |
| Blocking-worker capacity model (`WorkPool`) | Makes capacity collapse under latency visible (classic thread-per-request behaviour) | Async servers release resources while waiting, which would hide the cascade; a more realistic model would use actual thread or connection pools |
| Message queue for payments (SQS/Kafka/RabbitMQ) | Not used: deferral is a counter plus a 202 | A durable queue + outbox + consumer would make deferral real and reconcile later; needs infrastructure and exactly-once-effect design on the consumer |
| Service mesh (Envoy/Istio/Linkerd) for retries, breakers, timeouts | Not used: the application owns the policies so they can be inspected and varied per experiment | A mesh centralises policy and gives retry budgets and outlier detection for any language; less educational, more operational overhead, and per-request context (idempotency, degradation) still needs app logic |
| Redis for shared rate limiting | Not used: one gateway instance | Needed for a global limit across instances (atomic Lua token bucket); adds a network hop and a dependency whose failure needs its own fallback |
| Open-loop load with a cap and reported drops | Avoids coordinated omission yet protects the generator | Closed-loop is simpler and reflects a fixed user population, but hides latency growth under overload |
| Strict success vs availability, six outcomes | Prevents gaming through shedding or fallbacks | One error rate is easier to read but misleading |
| Nearest-rank percentiles on raw samples | Exact, simple, bounded by the request cap | HdrHistogram/t-digest for unbounded streams: constant memory, approximate |
| SSE | One-way push, auto-reconnect, proxy friendly | WebSocket (bidirectional, more complexity), polling (laggy) |
| zod strict schemas + `LimitProfile` | One validation point, same code for local and public limits | Hand-written validation: more code, easier to get wrong |
| One Docker image for everything | One build, a tiny compose file | Per-service images are more realistic but multiply build time |
| Hash routing, Recharts, React Flow | No server rewrites for GitHub Pages; declarative charts and graph | History routing needs rewrites; D3 gives more control for more code |
| Static GitHub Pages build replays real recorded results | Visitors can explore without a backend and never see fabricated data | A client-side simulator would be fabricated numbers |

---

## 5. Known limitations (say these before they are asked)

1. **Single host, loopback networking.** No real latency, loss, jitter or bandwidth limits. Results compare configurations to each other.
2. **Simulated services.** In-memory state and modelled service times; faults are real at HTTP/process level, behaviour is a model.
3. **Shared CPU.** The load generator runs in the control-plane process with the orchestrator and shares cores with the services; saturation distorts latency (reported via `clientDropped`, peak concurrency).
4. **Process mode shares one kernel scheduler;** compose isolates processes but does not set CPU limits.
5. **No deadline propagation.** Abandoned requests keep consuming upstream capacity.
6. **Breaker state is per process,** local to gateway and order; one instance of each service, so shared state is not needed here but would be at scale.
7. **Deferred payments have no reconciliation worker.** They are counted and acknowledged only.
8. **Bounded idempotency stores** (5000): keys can be evicted; no TTL; a key reused with a different body is not rejected.
9. **Shallow health checks** by design; they cannot reveal gray failure.
10. **Error injection happens before the handler,** so "commit then fail" is not modelled; only latency longer than the caller's timeout reproduces a lost acknowledgement.
11. **Statistics are pragmatic:** medians and min-max ranges, with `similar` (within tolerance) distinguished from `inconclusive` (differs but ranges overlap), hand-chosen tolerances, small samples; recovery resolution 0.5-1 s and success-rate based only.
12. **Scenario parameters are tuned** so each mechanism's effect is observable.
13. **One experiment at a time; history is in memory** and lost on restart; the memory guard counts the control plane and its child processes on Linux, but only the control plane in Compose mode.
14. **Control-plane API has no user authentication;** protection relies on limits and the public profile.
15. **Public deployment is heavily CPU-limited** (a fraction of a CPU, scaled-down rates); its numbers are not comparable with local runs. Compose mode was not run in the authoring sandbox but is covered by a CI smoke test.
16. **Connection errors are not subdivided** (refused vs reset vs DNS); tracing and structured logs are absent; no CPU or event-loop-lag metrics are captured during runs.

---

## 6. Approaches to scaling the application

The platform (what runs experiments):

1. **Separate the load generator** into its own process or host to remove CPU contention; later, several generators with a coordinator and merged raw samples/histograms.
2. **Job queue and workers:** the API enqueues experiment requests; workers claim jobs, each with an isolated environment (a compose stack or Kubernetes namespace per run).
3. **Durable storage:** results in a database or object storage; keep the bounded in-memory view as a cache. SSE fan-out through pub/sub when there are several API replicas.
4. **Tenancy and access control:** authentication, per-user quotas instead of per-IP buckets, audit log.
5. **Observability of the platform itself:** metrics, structured logs, tracing.

The system under test:

1. **Horizontal replicas** behind a load balancer; then breaker state, rate limits and idempotency stores become distributed problems (local-per-instance vs shared; Redis or a database with atomic claims).
2. **Service mesh or sidecars** for retries with budgets, outlier detection and circuit breaking in the data plane.
3. **Queue-based deferral** for payments with an outbox and a reconciliation consumer, making the fallback real.
4. **Real network chaos** (Toxiproxy, Chaos Mesh, `tc netem`) to add latency, loss and partitions that loopback cannot give.
5. **Deadline propagation** and adaptive concurrency limits (for example gradient-based) instead of static bulkhead sizes.

---

## 7. Implementation functions you should be able to explain

| File | Function / class | What it does | Complexity |
|---|---|---|---|
| `resilience/resilientClient.ts` | `ResilientClient.call` | Bulkhead acquire, then retry loop, release in `finally` | O(attempts) |
| | `callWithRetries` | Eligibility, breaker permit per attempt, record outcome, budget, backoff, sleep | O(attempts) |
| | `attempt` | One timed `fetch`; classify response or error into `FailureKind`; honour `x-rejected-by` | O(1) + I/O |
| `resilience/circuitBreaker.ts` | `tryAcquire`, `recordFailure`, `recordSuccess` | State machine with ring-buffer window and probe accounting | O(1) |
| | `maybeHalfOpen`, `transition` | Lazy open->half-open timer; reset counters on state change; notify listener | O(1) |
| `resilience/backoff.ts` | `backoffDelayMs` | Capped exponential delay with optional full jitter | O(1) |
| | `isRetryEligible`, `isRetryableFailure` | Idempotent method or key; transient failures only | O(1) |
| | `RetryBudget` | Token counter: deposit per call, withdraw per retry | O(1) |
| `resilience/bulkhead.ts` | `Bulkhead.acquire`, `makeRelease` | Concurrency cap, direct slot handover, queue timeout | O(1) typical |
| | `WorkPool.acquire/release` | Service capacity model returning `null` on overflow | O(1) typical |
| `resilience/tokenBucket.ts` | `tryRemove`, `refill` | Lazy refill, all-or-nothing take | O(1) |
| `resilience/lru.ts` | `get`, `set` | Map-order LRU | O(1) avg |
| `resilience/rng.ts` | `mulberry32`, `deriveSeed` | Seeded PRNG; label-based sub-seeds | O(1) |
| `resilience/config.ts` | `buildResilienceConfig` | UI toggles to per-downstream policies | O(1) |
| `faults/faultEngine.ts` | `decide`, `hang`, `clear` | Draw fault action; park request; release all | O(1), O(h) |
| `services/serviceBase.ts` | `serve` | Counters, pre-admission, pool slot, fault hook, service time, handler, release | O(1) + handler |
| | `mountAdmin` | Authenticated reset/fault/state/events/crash API | O(1) |
| | `defaultCrash` | Write crash marker, exit 137 | O(1) |
| `services/gateway.ts` | `preAdmission`, `getItem`, `postOrder` | Rate limit; stale-cache read; order call with key | O(1) + calls |
| `services/order.ts` | `createOrder`, `sendFailure` | Validation, idempotent store, price, payment, fallbacks; failure to HTTP mapping | O(1) + calls |
| `services/payment.ts` | `/charge` handler | Atomic check-and-commit by idempotency key | O(1) |
| `services/runService.ts` | `main`, `registerWithControlPlane` | Boot, crash marker wait, register with retries, SIGTERM | O(1) |
| `control/orchestrator.ts` | `start`, `execute`, `executeRun` | Admission, run ordering, phased run with faults, tick loop, cleanup | O(requests) |
| | `buildRunResult`, `cleanup` | Assemble `RunResult`; restore clean state | O(n log n) |
| `control/loadGenerator.ts` | `runLoad`, `classify`, `warmup` | Open-loop scheduler; outcome taxonomy; unmeasured warm-up | O(requests) |
| `control/metrics.ts` | `percentile`, `latencyStats`, `windowStats` | Nearest-rank statistics and rates | O(n log n) |
| | `MetricsCollector.timeline`, `drainInterval` | Bucketed series and live tick | O(n + B log n) |
| | `computeRecoveryTime` | First sustained return to 90% of baseline | O(B) |
| `control/comparison.ts` | `buildComparison`, `verdictFor`, `summarize` | Medians, tolerance and range-overlap verdicts (similar / inconclusive / better / worse), generated text | O(M R log R) |
| `control/validation.ts` | `resolveExperiment` | Strict validation, limit checks, scenario merge | O(request) |
| `control/serviceManager.ts` | `ProcessServiceManager.spawnService/crash/bringUp` | Child supervision, SIGKILL fault, restart | O(1) |
| | `pollOne`, `admin`, `clearFaults`, `waitHealthy` | Health monitor, authenticated admin calls | O(1) per service |
| `control/api.ts` | `createApp`, `ClientLimiter` | REST + SSE, per-client limiter, hardening headers | O(1) per request |
| `control/report.ts` | `toCsv`, `csvCell` | Two-section CSV with injection guard | O(R(phases + B)) |
| `shared/scenarios.ts` | `scaleScenario`, `resolvePools`, `deepMerge` | Apply `loadScale`; merge overrides | O(size) |
| `web/src/api/backend.ts` | `LiveBackend`, `StaticBackend` | REST/SSE vs recorded replay behind one interface | n/a |

---

## 8. Spoken answers for follow-up probes (short)

- "Why 0.5 s buckets?" Fine enough to see recovery within a few seconds, coarse enough to hold tens of requests at 40 req/s; it fixes resolution at 0.5-1 s.
- "Why median and not mean over repeats?" Robust to one noisy run; with 3 runs the median is the middle one.
- "Why a warm-up and a second reset?" Warm-up opens connections and warms the JIT; the second reset clears counters, caches and breaker state so warm-up leaves no trace in measurements.
- "Why does the gateway timeout exceed the leaf timeouts?" It must cover order's own downstream calls; otherwise the gateway would time out before order could finish even a healthy request. It is a static estimate (see Q7).
- "What happens if the control plane crashes mid-experiment?" In process mode the children die with it (or are left orphaned until stopped; `shutdown` handles SIGTERM/SIGINT cleanly but not a hard kill); history is lost because it is in memory.

---

## 9. Practical code-modification exercises

Each lists the goal, files, a hint, and how to verify. Do not run benchmarks and unit tests at the same time as a timing-sensitive measurement.

**Exercise 1. Add a leaky-bucket limiter.**
Goal: a rate limiter that releases requests at a constant rate through a bounded queue.
Files: new `server/src/resilience/leakyBucket.ts`; optionally `shared/types.ts` (`RateLimitConfig` gets `algorithm`), `resilience/config.ts`, `services/gateway.ts` (`preAdmission` is synchronous, so start with the "meter" variant).
Hint: the meter variant is `level = max(0, level - dt * leakPerSec)`; admit if `level + 1 <= capacity`, then `level += 1`. A queueing variant needs `preAdmission` to become async, which `ServiceBase.serve` does not currently await.
Verify: copy `tokenBucket.test.ts` with an injected clock: burst up to capacity, steady rate equals leak rate, never exceeds capacity. Discuss how it differs from the token bucket (smoothing vs burst).

**Exercise 2. Time-based breaker window.**
Goal: failure rate over the last N seconds instead of the last N calls.
Files: `resilience/circuitBreaker.ts`, `shared/types.ts` (`BreakerConfig.windowMs?`), `resilience/config.ts`, `control/validation.ts` (`breaker` schema).
Hint: keep per-second buckets `{total, failures}` in a ring of `windowSec` slots, rotate by `floor(clock()/1000)`; `minimumCalls` still applies to the total. Keep the count-based behaviour when `windowMs` is unset.
Verify: extend `circuitBreaker.test.ts` using the injected clock: failures older than the window stop counting; low traffic keeps it closed with fewer than `minimumCalls`.

**Exercise 3. Slow-call-rate trigger.**
Goal: open the breaker when too many calls are slow even if they succeed.
Files: `circuitBreaker.ts` (`recordSuccess(permit, durationMs)`, store slow flags in a second ring or bit flags), `BreakerConfig` (`slowCallMs`, `slowCallRateThreshold`), `resilientClient.ts` (`callWithRetries`).
Hint: `res.durationMs` in `attempt` is measured from the start of the whole call (`started`), so it includes earlier attempts and backoff; measure per attempt inside `attempt` instead. Decide whether a slow call counts as a failure or as a separate rate.
Verify: unit test in `resilientClient.test.ts` with a fake fetch that responds slowly but successfully; assert the breaker opens and `circuit_open` follows.

**Exercise 4. Add p99.9.**
Goal: report the 99.9th percentile of success latency.
Files: `shared/types.ts` (`LatencyStats.p999`), `control/metrics.ts` (`latencyStats`, empty case), `control/comparison.ts` (new `MetricSpec`), `control/report.ts` (column at the end), UI formatting if displayed.
Hint: `percentile(sorted, 99.9)` already works. With nearest rank, `n < 1000` makes p99.9 equal the maximum; the public profile caps a whole run at 2500 requests, so a fault phase has far fewer. Decide whether to show it only when `count >= 1000`.
Verify: extend `metrics.test.ts` (known array of 1000 values); run `npm run typecheck` to find every place the type is constructed.

**Exercise 5. Add a new scenario.**
Goal: for example "intermittent payment hangs" using `timeoutRate`.
Files: `shared/scenarios.ts` (`SCENARIOS`), `ScenarioId` in `shared/types.ts`, `SCENARIO_IDS` in `control/validation.ts`; check the UI scenario list (it reads `config.scenarios`).
Hint: use `faults: [{service:'payment', fault:{timeoutRate:0.3, hangMs: 5000}}]`; make sure `hangMs` is reachable (it is in `faultSchema`, but the user-settable `params.fault` schema does not include it). Write `hypothesis` as something the data could refute.
Verify: `validation.test.ts` "accepts every built-in scenario"; a quick run through the API or the CLI (`npm run bench -- --scenarios <id> --quick`) when the machine is idle; an integration test modelled on `experiments.test.ts`.

**Exercise 6. Honour Retry-After.**
Goal: when a downstream answers 429 or 503 with `Retry-After`, wait at least that long (capped) before retrying.
Files: `resilience/backoff.ts` (a policy helper), `resilience/resilientClient.ts` (`attempt` captures the header; `callWithRetries` uses `max(backoff, retryAfter)`), `isRetryableFailure` (429 is currently `http_4xx`, not retryable).
Hint: in this project only the load generator receives the gateway's 429, and it does not retry, so the policy has no live effect unless a downstream service also returns it. Add an optional limiter in `PaymentService` via `preAdmission` to exercise the path, or test with a fake fetch only.
Verify: `resilientClient.test.ts` with scripted `{status:429, headers:{'retry-after':'1'}}` then 200 and a cap; assert the delay.

**Exercise 7. Per-client rate limiting at the gateway.**
Goal: limit each client separately instead of one global bucket.
Files: `services/gateway.ts` (`preAdmission` has `req`), reuse `LruCache<string, TokenBucket>` as `ClientLimiter` does; client identity from a header such as `x-client-id` (loopback means every client has the same IP).
Hint: bound memory with the LRU (500 clients); decide what to do when the header is missing; the load generator would need to send the header, or the scenario would not show a difference.
Verify: integration test modelled on the gateway-429 test in `resilience-live.test.ts` with two client ids, one exceeding its quota.

**Exercise 8. Persist experiment history to disk.**
Goal: survive restarts.
Files: new `server/src/control/persistentStore.ts`; `orchestrator.ts` constructor; `server.ts` wiring.
Hint: do NOT add `fs` to `control/store.ts`: the browser bundle imports `summarize` from it, so Node imports would break the web build. Write JSON per experiment on completion, load the newest `maxStoredExperiments` on start, delete older files. On Render free the disk is ephemeral, so this helps local and compose runs only.
Verify: a test that completes a quick experiment, restarts `startControlPlane` with the same data dir (an env var in `config.ts`), and finds it via `GET /api/experiments`.

**Exercise 9. Deadline propagation via a header.**
Goal: pass the remaining time budget downstream and stop work when it is exhausted.
Files: `resilientClient.ts` (`CallRequest.deadlineAt?`; cap `AbortSignal.timeout` at `min(policy.timeoutMs, remaining)`; add header `x-deadline-ms` with the remaining budget), `services/serviceBase.ts` (`serve` parses it and stores `res.locals.deadlineAt`), `gateway.ts` and `order.ts` (pass it to `call`).
Hint: use a relative remaining budget, not an absolute timestamp, to avoid clock-skew questions; refuse to start a retry when remaining is less than the next backoff plus a minimum attempt time.
Verify: unit test with fake fetch asserting the header decreases across retries; integration test where the gateway's budget is short and the order service makes no payment call after it expires.

**Exercise 10. Add a CSV column.**
Goal: add `success_max_ms` (maximum success latency per phase).
Files: `control/report.ts` (`toCsv` header and `phaseRows`).
Hint: append the column at the end of the phase section so existing consumers and the e2e check on the leading columns (`experiment,scenario,config,repeat,phase`) keep working; keep header and row lengths equal.
Verify: `validation.test.ts` "writes a header row and both sections"; add an assertion that header and every phase row have the same number of cells.

**Exercise 11. Model "commit then fail".**
Goal: a fault that executes the handler and then returns an error, so a retry hits the idempotency store.
Files: `faults/faultEngine.ts` (new action, for example `errorAfterCommit`), `services/serviceBase.ts` (`serve`: run the handler, then overwrite the response), `shared/types.ts` `FaultConfig`, `faultSchema`.
Hint: the handler writes to `res`; you need to buffer or intercept the response, or let the handler finish and `destroy()` the socket.
Verify: integration test: with this fault at 100% on payment and retries enabled, order eventually fails but `chargesCommitted` stays at one per key and `idempotentReplays` grows.

**Exercise 12. In-flight marker for duplicate keys.**
Goal: make `OrderService` safe for concurrent duplicates without relying on payment.
Files: `services/order.ts` (`createOrder`).
Hint: store a `{state:'in_progress'}` entry right after the replay check (before the first `await`); concurrent duplicates get 409 (or wait on the same promise); replace with the final result, and delete on failure so a retry can proceed.
Verify: integration test sending two simultaneous POSTs with one key and a slow payment; assert one `payment.received` and no double order.

### Solution sketches (to check your approach, not to paste)

**Exercise 1: leaky-bucket meter** (`resilience/leakyBucket.ts`):

```ts
import { systemClock, type Clock } from './clock.js';

export class LeakyBucketMeter {
  private level = 0;
  private last: number;
  constructor(
    private readonly capacity: number,
    private readonly leakPerSec: number,
    private readonly clock: Clock = systemClock,
  ) {
    if (!(capacity > 0) || !(leakPerSec > 0)) throw new RangeError('capacity and leakPerSec must be > 0');
    this.last = clock();
  }
  tryAdmit(n = 1): boolean {
    const now = this.clock();
    this.level = Math.max(0, this.level - (Math.max(0, now - this.last) / 1000) * this.leakPerSec);
    this.last = now;
    if (this.level + n > this.capacity) return false;
    this.level += n;
    return true;
  }
}
```

Compare with `TokenBucket`: here the state is "how full is the bucket" (inverse of tokens), and the two are the same limiter seen from opposite sides. The queueing leaky bucket differs: it delays instead of rejecting.

**Exercise 4: p99.9.** In `metrics.ts` add `p999: percentile(sorted, 99.9)` next to `p99` in `latencyStats` and `p999: null` in the empty case; add `p999: number | null` to `LatencyStats` in `shared/types.ts`; the compiler then lists the remaining constructors (`npm run typecheck`). Test: 1000 values `1..1000` give `percentile(sorted, 99.9) === 999`.

**Exercise 7: per-client limiter in the gateway** (inside `GatewayService`):

```ts
private clients = new LruCache<string, TokenBucket>(500);

protected override preAdmission(req: Request, res: Response): boolean {
  const id = req.header('x-client-id') ?? 'anonymous';
  let bucket = this.clients.get(id);
  if (!bucket) {
    bucket = new TokenBucket({ capacity: 20, refillPerSec: 10 });
    this.clients.set(id, bucket);
  }
  if (bucket.tryRemove(1)) return false;
  this.rateLimited++;
  res.setHeader('x-rejected-by', 'rate_limiter');
  res.setHeader('retry-after', '1');
  res.status(429).json({ error: 'rate limited' });
  return true;
}
```

Remember to clear `clients` in `resetState`, to keep the existing global limiter if you want both, and to decide the quota from `ResilienceConfig` instead of hard-coded numbers (which means touching `types.ts`, `config.ts` and the zod schema).

**Exercise 10: CSV column.** In `toCsv` append `'success_max_ms'` to the header array of the first section, and `w.latency.success.max` as the last cell in `phaseRows`. Header and rows must have equal length; the e2e test only checks the leading columns.

---

## 10. Learning roadmap (7 days)

Time per day is a guide (2-4 hours). Each day ends with questions you must be able to answer without looking.

**Day 1: the big picture and the contract.**
Read: `README.md`, `docs/ARCHITECTURE.md`, `server/src/shared/types.ts`, `server/src/shared/scenarios.ts` (pools, `PROTECTED_BASE`, the six scenarios, limits). Skim `docs/CODE_WALKTHROUGH.md` sections 1, 2, 4.
Do: start the app locally (when no benchmark is running) and run the guided demo once; open a result JSON.
Be able to answer: what does the system do and why; the topology and the six scenarios; what protected vs unprotected means; the six outcomes; what `LimitProfile` is. (Q34, introductions 1.1 and 1.2.)

**Day 2: the resilience algorithms.**
Read: `resilience/circuitBreaker.ts`, `backoff.ts`, `tokenBucket.ts`, `bulkhead.ts`, `lru.ts`, `clock.ts`, `rng.ts`, then their unit tests in `test/unit/`.
Do: add one test case to `circuitBreaker.test.ts` (for example a half-open reopen) and watch it pass.
Be able to answer: Q1-Q5, Q8, Q28, the complexity table rows for these files; draw the breaker state diagram from memory.

**Day 3: the client and the services.**
Read: `resilience/resilientClient.ts`, `resilience/config.ts`, `services/serviceBase.ts`, `gateway.ts`, `order.ts`, `payment.ts`, `catalog.ts`, `runService.ts`, `faults/faultEngine.ts`; tests `resilientClient.test.ts`, `faultEngine.test.ts`, `integration/services.test.ts`, `resilience-live.test.ts`.
Do: trace one POST /api/orders on paper using `CODE_WALKTHROUGH.md` section 2, naming each function.
Be able to answer: Q6, Q7, Q9, Q10, Q36, Q37, Q39; where each mechanism applies; what happens when payment returns 503 in each configuration.

**Day 4: the control plane and load.**
Read: `control/orchestrator.ts`, `loadGenerator.ts`, `serviceManager.ts`, `validation.ts`, `api.ts`, `config.ts`, `server.ts`.
Do: follow `executeRun` line by line and write the phase timeline on paper; locate every place a limit is enforced (`CODE_WALKTHROUGH.md` section 7).
Be able to answer: Q11, Q17, Q18, Q19, Q20, Q22, Q29, Q30; why the second reset exists; how a crash works in process vs container mode.

**Day 5: metrics, comparison, results.**
Read: `control/metrics.ts`, `comparison.ts`, `report.ts`, `store.ts`, `cli/benchmark.ts`, `server/test/unit/metrics.test.ts`, `integration/experiments.test.ts`; then `README.md` "Benchmark results", `docs/BENCHMARK_METHODOLOGY.md` and one file in `benchmarks/results/`.
Do: compute a nearest-rank p95 by hand for ten numbers; hand-trace `computeRecoveryTime` on a small timeline.
Be able to answer: Q12-Q16, Q35, Q38, Q40; read your own results aloud with their caveats (conditions, repeats, seed), without inventing numbers.

**Day 6: frontend, delivery, deployment.**
Read: `web/src/App.tsx`, `api/backend.ts`, `api/lab.tsx`, `pages/Lab.tsx`, `components/charts.tsx`, `e2e/*.ts`, `Dockerfile`, `docker-compose.yml`, `render.yaml`, `.github/workflows/*.yml`.
Do: change one UI label and see it in the dev server; trace how a `tick` event becomes a chart point.
Be able to answer: Q21, Q23, Q24, Q25, Q27, Q31, Q32, Q33; LiveBackend vs StaticBackend and why.

**Day 7: modify and rehearse.**
Do: complete at least three exercises from section 9 (suggest 4, 10 and 7), each with a test. Then answer Q1-Q40 aloud, timing yourself to about two minutes each, and record the introductions.
Be able to answer: any "change X" question by naming files; any "why not Y" question by naming the alternative and its cost.

### Final self-check

Tick each only if you can do it without notes.

- [ ] Explain the breaker's three states, the two transition conditions, and why half-open exists.
- [ ] Explain why a retry loop checks the breaker per attempt and why the bulkhead wraps the retries.
- [ ] Calculate worst-case retry amplification for two stacked layers.
- [ ] Say exactly when a POST may be retried and what the server must do.
- [ ] Describe what happens, function by function, when payment returns 503 under each configuration.
- [ ] Define the six outcomes and show why a rejection is not a success.
- [ ] Define nearest-rank p95 and compute one by hand.
- [ ] Explain open versus closed loop and what `clientDropped` means.
- [ ] State the recovery-time definition and its resolution.
- [ ] Explain what seeds do and do not make reproducible.
- [ ] Explain what a hung request is, how it is released, and why it must be.
- [ ] Explain how a process kill differs from an injected 503 from the client's view.
- [ ] Name three places where limits are enforced and what each protects.
- [ ] Explain why SSRF is prevented by design here.
- [ ] State five limitations without looking.
- [ ] Explain what you would change to run this across many machines.
- [ ] Open `benchmarks/results/*.json` and describe one result with its caveats.
- [ ] Make a small code change (new column, new percentile, new scenario) and verify it with a test.
- [ ] Say honestly which parts you used AI help for and demonstrate that you understand them.
