# Code walkthrough

A guided tour of ResilienceLab for someone who has to explain and modify it. Every claim here points at a file and a function. Where a number appears (pool sizes, thresholds) it is a constant you can find in the code. Measured results are NOT quoted here: see the "Benchmark results" section of `README.md` and `benchmarks/results/*.json`.

Reading order that works: sections 1 -> 2 -> 3 (the resilience core and one request), then 4 -> 5 (how an experiment is measured), then 6 -> 8 (faults, limits, UI), then the two lookup tables at the end.

---

## 1. Repo map

```
resilience-lab/
├── server/                         Node 20+/TypeScript backend (ESM, express, zod). No resilience library: everything is hand-written.
│   └── src/
│       ├── server.ts               startControlPlane(): HTTP server + ServiceManager + Orchestrator; main() for production
│       ├── resilience/             The algorithms. Pure, no I/O except resilientClient (fetch) and bulkhead timers
│       │   ├── resilientClient.ts  ResilientClient: composes bulkhead -> breaker -> timeout -> retry for one downstream
│       │   ├── circuitBreaker.ts   CircuitBreaker: count-based sliding window (ring buffer), closed/open/half_open
│       │   ├── backoff.ts          backoffDelayMs, isRetryEligible, isRetryableFailure, RetryBudget
│       │   ├── bulkhead.ts         Bulkhead (client-side concurrency cap) and WorkPool (service capacity model)
│       │   ├── tokenBucket.ts      TokenBucket: lazy-refill rate limiter
│       │   ├── lru.ts              LruCache on Map insertion order
│       │   ├── clock.ts            Clock type, systemClock, sleep()  (injectable time)
│       │   ├── rng.ts              mulberry32 seeded PRNG, deriveSeed()
│       │   └── config.ts           buildResilienceConfig(): UI toggles -> low-level policies pushed to gateway/order
│       ├── faults/faultEngine.ts   FaultEngine: decide() latency/error/hang, hang(), clear()
│       ├── services/               The four simulated services, each a separate OS process in process mode
│       │   ├── serviceBase.ts      ServiceBase: route(), serve(), admin API, /health, defaultCrash()
│       │   ├── gateway.ts          GatewayService: rate limiter, GET catalog item (stale cache), POST /api/orders
│       │   ├── order.ts            OrderService: createOrder (price lookup, payment, idempotent store, fallbacks); sendFailure()
│       │   ├── payment.ts          PaymentService: POST /charge with idempotency store
│       │   ├── catalog.ts          CatalogService: deterministic in-memory catalogue (CATALOG_SIZE = 200)
│       │   └── runService.ts       Process entry point (SERVICE env var), registration, crash marker, SIGTERM handling
│       ├── control/                The control plane: runs experiments, measures, serves the API
│       │   ├── orchestrator.ts     Orchestrator: start/cancel/execute/executeRun/buildRunResult/cleanup
│       │   ├── loadGenerator.ts    runLoad() open-loop generator, classify(), warmup()
│       │   ├── metrics.ts          MetricsCollector, windowStats, percentile, computeRecoveryTime
│       │   ├── comparison.ts       buildComparison(): per-metric medians, verdicts, conclusions/trade-offs/caveats
│       │   ├── validation.ts       resolveExperiment(): strict zod schemas + limit checks
│       │   ├── serviceManager.ts   ServiceManager base, ProcessServiceManager (spawn/kill), RemoteServiceManager (compose)
│       │   ├── api.ts              createApp(): REST + SSE, ClientLimiter, security headers, static UI
│       │   ├── config.ts           loadSettings(): fixed list of env vars
│       │   ├── store.ts            ExperimentStore (bounded in-memory history), summarize()
│       │   └── report.ts           toCsv(), csvCell() (formula-injection guard)
│       ├── shared/                 Contract shared with the web UI (pure TS, no Node imports)
│       │   ├── types.ts            All interfaces: FaultConfig, MechanismSettings, RunResult, StreamEvent, ...
│       │   └── scenarios.ts        DEFAULT_POOLS, UNPROTECTED_BASE/PROTECTED_BASE, SCENARIOS, LOCAL_LIMITS/PUBLIC_LIMITS, scaleScenario, resolvePools, METRIC_DEFINITIONS
│       └── cli/benchmark.ts        Headless runner: starts the real control plane, runs paired experiments, writes JSON
│   └── test/{unit,integration}/    vitest. Unit = algorithms with fakes/injected clocks; integration = real child-process services
├── web/                            React 18 + Vite UI (Recharts, React Flow). See section 8
│   └── src/{App.tsx, api/, pages/, components/, lib/}
├── e2e/                            Playwright specs run against the PRODUCTION build (live.*.spec.ts)
├── benchmarks/results/             JSON written by `npm run bench` (the recorded results)
├── docs/                           Architecture, algorithms, decisions, limitations, methodology, and these two guides
├── scripts/                        dev.mjs, package-zip.mjs, sync-recorded.mjs, windows/*.ps1|cmd helpers
├── Dockerfile                      One image for the control plane AND each service (multi-stage, runs as user node)
├── docker-compose.yml              Control plane + 4 service containers on an internal network ("remote" mode)
├── render.yaml                     Render Blueprint: one free web service, LAB_PROFILE=public, child-process services
└── .github/workflows/              ci.yml (lint, typecheck, tests, e2e, bench smoke, compose smoke), pages.yml (static build)
```

Topology (edges from `SERVICE_EDGES` in `shared/types.ts`):

```mermaid
flowchart LR
  LG[Load generator<br/>runLoad in control plane] --> GW[gateway]
  GW --> CAT[catalog]
  GW --> ORD[order]
  ORD --> CAT
  ORD --> PAY[payment]
  CP[Control plane<br/>Orchestrator + API] -. admin API: reset, fault, state, events, crash .-> GW
  CP -.-> CAT
  CP -.-> ORD
  CP -.-> PAY
```

Only the dashed admin edges carry control traffic. Services do not call each other's admin API and the control plane never takes a URL from a user.

---

## 2. Request lifecycle: POST /api/orders

Setup that matters before the first request: in a run, `Orchestrator.executeRun` called `resetAll()`, which POSTs `/admin/reset` to every service with `{seed, pool, resilience}`. That is what turns the idle `PASSTHROUGH_POLICY` clients in gateway and order into real policies (`ServiceBase.mountAdmin` -> `applyResilience` -> `ResilientClient.configure`).

```mermaid
sequenceDiagram
  autonumber
  participant L as runLoad (loadGenerator.ts)
  participant G as GatewayService
  participant O as OrderService
  participant C as CatalogService
  participant P as PaymentService
  L->>G: POST /api/orders  Idempotency-Key: runTag-n  (AbortSignal.timeout(clientTimeoutMs))
  Note over G: ServiceBase.serve: preAdmission token bucket (429 + x-rejected-by: rate_limiter)<br/>then WorkPool.acquire (503 overloaded if queue full)<br/>then FaultEngine.decide, sleep(serviceTimeMs)
  G->>G: GatewayService.postOrder (validates key)
  G->>O: ResilientClient(order).call -> bulkhead.acquire -> callWithRetries -> breaker.tryAcquire -> attempt (timeout orderRouteTimeoutMs)
  Note over O: ServiceBase.serve (own pool, own fault engine)
  O->>O: OrderService.createOrder: validate, orders.get(key) replay check
  O->>C: ResilientClient(catalog).call GET /items/:id (breaker, retry, timeoutMs; no bulkhead here)
  C-->>O: price (or failure -> stale priceCache fallback, x-degraded: stale-price)
  O->>P: ResilientClient(payment).call POST /charge, idempotencyKey = pay_<key> (bulkhead paymentMax, breaker, retry)
  Note over P: serve -> fault.decide -> sleep(40 ms) -> handler: store.get(key) else commit + store.set (no await between)
  P-->>O: 201 charge (or 503/timeout/circuit_open)
  alt payment failed and fallback enabled and not 4xx
    O->>O: status = pending_payment, pending.push(orderId), 202 + x-degraded: payment-deferred
  else payment failed, no fallback
    O-->>G: sendFailure: 502/504, or 503 + x-rejected-by
  end
  O->>O: orders.set(key, stored result)
  O-->>G: 201 paid (or 202 degraded)
  G-->>L: same status; x-attempts, x-retries, x-degraded, x-idempotent-replay copied
  Note over L: await r.arrayBuffer(); classify(status, headers) -> Outcome; collector.end(sample)
```

### Step by step with function names

1. **Client side, `runLoad` (`control/loadGenerator.ts`).** `issue()` decides order vs catalog with the seeded `rng`, builds `Idempotency-Key: ${runTag}-${n}`, and calls `fetch` with `AbortSignal.timeout(clientTimeoutMs)`. `collector.begin()` was called first so `inFlight` is accurate. This is the outermost deadline.
2. **Gateway admission, `ServiceBase.serve` (`services/serviceBase.ts`).** Order of events: `c.received++`, register a `finish` listener for status-class counters, `preAdmission` (gateway override: `TokenBucket.tryRemove(1)`, otherwise 429 with `x-rejected-by: rate_limiter` and `retry-after: 1`), then `WorkPool.acquire()`. A `null` from `acquire` (queue at `queueLimit`) becomes `503 overloaded`. The slot is held until `finally { release() }`, i.e. through all downstream calls: this is the "blocking worker" model that makes slow dependencies exhaust capacity.
3. **Fault hook.** Still inside `serve`, `FaultEngine.decide()` may add latency (`sleep`), choose `hang` (park via `FaultEngine.hang`, answer 503 only if released), or choose `error` (reply with `errorStatus`, optionally after `serviceTimeMs` when `errorAfterWork`). Injected faults run BEFORE the business handler, so an injected error never commits anything.
4. **`GatewayService.postOrder`.** Requires `Idempotency-Key` (<= 128 chars), then `this.order.call({method:'POST', path:'/orders', body, idempotencyKey: key})`. After the call it copies `x-attempts`/`x-retries`, and on success forwards `x-degraded` and `x-idempotent-replay`. On failure `sendFailure(res, r, 'order')` (exported from `order.ts`) maps the failure kind to a status and, for breaker/bulkhead, sets `x-rejected-by`.
5. **`ResilientClient.call` (`resilience/resilientClient.ts`).** Counts the call, then `bulkhead.acquire()` if configured (rejection becomes `kind: 'bulkhead_full'`, status 503, no network). The bulkhead wraps the whole retry loop, so retries cannot raise concurrency above the cap.
6. **`callWithRetries`.** Computes `maxRetries` only if `isRetryEligible(method, hasKey)` (GET/HEAD/OPTIONS/PUT/DELETE, or any request with an idempotency key). Calls `budget.deposit()` once per call. Then loops: `breaker.tryAcquire()` (open -> `circuit_open`, 503, returns immediately), `attempt()`, then `breaker.recordFailure/recordSuccess(permit)`, then the retry decision: `retries < maxRetries`, `isRetryableFailure(kind, status)`, `budget.tryWithdraw()`, `backoffDelayMs(retries, cfg, rng)` + `sleep`.
7. **`attempt`.** `fetchImpl(baseUrl + path, {signal: AbortSignal.timeout(policy.timeoutMs)})`. Network error names `TimeoutError`/`AbortError` -> `kind: 'timeout'` (504); any other throw -> `kind: 'connect'` (502). HTTP >= 500 with `x-rejected-by: circuit_breaker|bulkhead` -> `remote: true` (a deliberate rejection from further down: propagated, never retried, but it DOES count as a failure for this breaker, see the `failure` expression in `callWithRetries`). Other 5xx -> `http_5xx`; 4xx -> `http_4xx` (not retried, not a breaker failure).
8. **Order service, `OrderService.createOrder`.** Validates `itemId`/`qty`, then `orders.get(key)`: a hit returns the stored result with `x-idempotent-replay: true`. Price lookup: `catalog.call(GET /items/:id)`; on non-4xx failure and `staleCatalogFallback`, uses `priceCache` (marks `stale-price`). Charge: `payment.call` with `idempotencyKey: 'pay_' + key`. On failure with `deferPaymentFallback` and not 4xx: status `pending_payment`, `pending.push(orderId)` (bounded to 1000), HTTP 202 and `x-degraded: payment-deferred`. Result stored with `orders.set(key, ...)`.
9. **Payment, `PaymentService` `/charge` handler.** After the base-class pool/fault/service-time steps: validates `amountCents`, `store.get(key)` replay check, else `chargesCommitted++` and `store.set(key, ...)`. There is no `await` between check and commit, so two concurrent requests with one key cannot both commit (JavaScript runs the handler to completion).
10. **Back at the client.** `runLoad` awaits `r.arrayBuffer()` (so body transfer is inside latency), calls `classify(r.status, r.headers)` and `collector.end({t: tIssue, latencyMs, outcome, status, kind})`.

### Where each mechanism applies

| Mechanism | Where | Scope |
|---|---|---|
| Token bucket (ingress) | `GatewayService.preAdmission` | Before a worker slot is taken; only when `rateLimit` enabled |
| Worker pool / capacity model | `ServiceBase.serve` + `WorkPool` | Every service, always on (it is the system under test) |
| Bulkhead | `ResilientClient.call` | Gateway->catalog (`catalogMax`), gateway->order (`orderMax`), order->payment (`paymentMax`). Order->catalog has none (`buildResilienceConfig` passes `null`) |
| Circuit breaker | `callWithRetries` | One instance per `ResilientClient`, so 4 breakers total: gw->catalog, gw->order, order->catalog, order->payment |
| Timeout | `attempt` (`AbortSignal.timeout`) | Per attempt, not per call. `timeoutMs` for leaf calls, `orderRouteTimeoutMs` for gateway->order |
| Retry + backoff + jitter | `callWithRetries`, `backoffDelayMs` | Order->payment, order->catalog, gateway->catalog always when enabled; gateway->order only if `retryAtGatewayOrder` |
| Retry budget | `RetryBudget` | Per `ResilientClient` (not shared across clients) |
| Idempotency | `OrderService.orders`, `PaymentService.store` | Keys `K` at the order layer and `pay_K` at the payment layer |
| Stale-cache fallback | `GatewayService.getItem`, `OrderService` price cache | Only for non-4xx failures; always labelled `x-degraded` |
| Deferred payment | `OrderService.createOrder` | 202 + `pending_payment`; there is no reconciliation worker |

Things worth being able to say out loud: the retry loop re-checks the breaker on every attempt; the bulkhead is held across backoff sleeps; there is no deadline propagation, so when the gateway's `orderRouteTimeoutMs` fires the order service keeps working (and the payment may still commit, which is exactly why the key matters).

---

## 3. Resilience building blocks in detail

| File | Key facts to remember |
|---|---|
| `circuitBreaker.ts` | Ring buffer `ring[]` of the last `windowSize` outcomes, running `failures` count. Opens when `ringCount >= minimumCalls` and `failureRate() >= failureRateThreshold`. `maybeHalfOpen()` is lazy (checked in `getState`/`tryAcquire`, no timer). Half-open admits at most `halfOpenMaxCalls` concurrent probes via `Permit.probe`; `halfOpenSuccessThreshold` probe successes close it and clear the window; one probe failure reopens and restarts the clock. Every permit carries the `generation` it was issued in; the generation advances on every transition and `reset()`, and `recordSuccess`/`recordFailure` ignore permits from any other generation (stale probes and long closed-state calls cannot touch the current state or window). Closing resets the window in O(1) (counters only, no array refill). Injectable `Clock`. |
| `backoff.ts` | `backoffDelayMs`: `ceiling = min(capMs, baseMs * 2^retryIndex)`; `full` jitter returns `rng() * ceiling`. `RetryBudget`: `deposit()` adds `ratio` tokens (cap `maxTokens = 50`, initial 5), `tryWithdraw()` takes 1. |
| `bulkhead.ts` | `Bulkhead.acquire()` returns a one-shot `release` closure; waiters are handed the slot directly (no `active--`/`active++` gap). `WorkPool` is the same shape but returns `null` instead of throwing and exposes `maxActive`/`maxQueued`. |
| `tokenBucket.ts` | Lazy refill: `tokens = min(capacity, tokens + elapsed * refillPerSec)` computed on each call, no timer. `tryRemove(n)` is all-or-nothing. |
| `lru.ts` | `Map` keeps insertion order. `get` deletes and re-inserts to mark recent use; `set` evicts `map.keys().next()` when over capacity. |
| `rng.ts` | `mulberry32(seed)` 32-bit PRNG; `deriveSeed(seed, label)` hashes a label so each (service, downstream) pair has an independent stream. |
| `config.ts` | `buildResilienceConfig(settings, seed)`: breaker config is shared by all four clients; `halfOpenSuccessThreshold = min(2, halfOpenMaxCalls)`; bulkhead `maxQueue` is always 0 (fail fast). |

Defaults you can quote (from `shared/scenarios.ts`): service pools `gateway 48/300/1 ms`, `catalog 4/100/15 ms`, `order 24/100/3 ms`, `payment 4/60/40 ms` (concurrency / queue limit / service time). `PROTECTED_BASE`: `timeoutMs 400`, `orderRouteTimeoutMs 1200`, 2 retries with `baseMs 50`, `capMs 400`, full jitter, `budgetRatio 0.2`; breaker window 20, minimum calls 10, threshold 0.5, `openMs 2000`, 3 half-open probes. `UNPROTECTED_BASE` has everything off with 5000/6000 ms timeouts.

---

## 4. Experiment lifecycle

Entry points: `POST /api/experiments` (`api.ts`) or `Orchestrator.start` called directly by the benchmark CLI and tests.

```mermaid
flowchart TD
  A[POST /api/experiments] --> B{ClientLimiter.allow?}
  B -- no --> B1[429]
  B -- yes --> C[Orchestrator.start]
  C --> C1{active experiment?}
  C1 -- yes --> C2[409]
  C1 -- no --> C3{RSS > maxRssMb?}
  C3 -- yes --> C4[503]
  C3 -- no --> C5[resolveExperiment: zod strict + limits]
  C5 -- errors --> C6[400 with details]
  C5 -- ok --> D[store.add, active = id, execute in background; reply 202 id]
  D --> E[execute: build run order<br/>compare mode alternates which config runs first per repeat]
  E --> F[executeRun for each run]
  F --> F1[ensureAllUp, clearFaults, resetAll with seed, pools, resilience]
  F1 --> F2[warmup 20 requests, unmeasured]
  F2 --> F3[resetAll again: clears warm-up counters, caches, breakers; keeps warm connections]
  F3 --> F4[t0 = now, measuring = true, start 500 ms tick timer]
  F4 --> G[runLoad: phase 0 baseline]
  G --> H[phase 1 onPhaseStart: apply faults via admin API, or crash payment]
  H --> I[phase 2 onPhaseStart: clearFaults, ensureUp crashed service]
  I --> J[drain in-flight, final pollBreakers, GET /admin/state counters]
  J --> K[buildRunResult: stats, timeline, recovery, counters]
  K --> L{more runs and not aborted/failed?}
  L -- yes --> F
  L -- no --> M[finally: cleanup, buildComparison, emit experiment_done, active = null]
```

Per-run safety nets inside `executeRun`:

- **Watchdog:** `setTimeout(runSec + 25 s)` aborts the run (`timedOut`), recorded as `status: 'failed'`.
- **Tick timer (`TICK_MS = 500`):** `collector.drainInterval` -> SSE `tick`; `progress(...)`; `void pollBreakers()`; RSS check that aborts on `memoryAbort`.
- **`pollBreakers`:** pulls `GET /admin/events?since=seq` from gateway and order (breaker transitions are logged in `ServiceBase.recordBreaker`, max 500 entries), converts `ts` to seconds since `wall0`, merges into `events` and `transitions`. The `polling` flag prevents overlap.
- **Phase boundaries:** `runLoad` uses an absolute schedule from `t0`, so awaiting `onPhaseStart` (a few ms of admin calls) cannot shift boundaries relative to `phaseAt` in the collector.
- **Fault application:** scenario faults come from `exp.scenario.faults`; for the first fault only, user `params.fault` is merged over it. Crash scenarios call `manager.crash(svc, downMs)`; recovery starts with `clearFaults` and a best-effort `ensureUp`.
- **Outcome states:** `cancelled` (user abort, partial results kept), `failed` (watchdog, memory abort, exception). `execute` stops at the first failed or cancelled run and `finally` always runs `cleanup()` (`setMonitorInterval(1000)`, `clearFaults`, `ensureAllUp`, `clearFaults`).
- **Ordering and seeds:** in compare mode repeat `r` runs `[unprotected, protected]` for even `r` and `[protected, unprotected]` for odd `r`. The seed for a run is `params.seed + repeat`, identical for both configurations in a pair.

```mermaid
stateDiagram-v2
  [*] --> running: Orchestrator.start
  running --> completed: all runs finished
  running --> cancelled: cancel() or resetAll()
  running --> failed: run failed (watchdog, memory, exception)
  completed --> [*]
  cancelled --> [*]
  failed --> [*]
```

---

## 5. Metrics pipeline

```mermaid
flowchart LR
  R[HTTP response or error] --> CL[classify in loadGenerator.ts]
  CL --> S[Sample: t, latencyMs, outcome, status, kind]
  S --> MC[MetricsCollector.samples]
  MC --> WS[windowStats per phase / overall]
  MC --> TL[timeline: 0.5 s buckets by ISSUE time]
  TL --> RT[computeRecoveryTime]
  WS --> RR[RunResult]
  TL --> RR
  RT --> RR
  RR --> BC[buildComparison: medians, verdicts, text]
  MC --> DI[drainInterval each 500 ms -> SSE tick]
```

1. **Classification, `classify(status, headers)`.** Order of checks matters: 429 or `x-rejected-by: rate_limiter` -> `rate_limited`; `x-rejected-by: circuit_breaker|bulkhead` -> `rejected`; 504 -> `timeout`; 2xx with `x-degraded` -> `degraded`; other 2xx -> `success`; everything else -> `failed`. A client-side `TimeoutError`/`AbortError` is `timeout`; any other thrown error is `failed`. Six outcomes, defined in `shared/types.ts` (`OUTCOMES`).
2. **Storage, `MetricsCollector`.** `begin(tMs)` tracks in-flight and peak; `end(sample)` appends a `Sample` with `phase = phaseAt(sample.t, plan)` (phase by ISSUE time) and updates the live-interval accumulator. Memory is bounded by the request cap in `validation.ts` (`maxRequestsPerRun`). `drop()` counts requests the generator refused to send because `collector.active >= maxInFlight`.
3. **Window statistics, `windowStats(samples, durationSec)`.** Counts per outcome and four separate latency populations: success, degraded, failure (failed + timeout), rejected (rate_limited + rejected). `successRate = success/total`, `availability = (success+degraded)/total`, `errorRate = (failed+timeout)/total`, `rejectionRate = (rate_limited+rejected)/total`, `goodputRps = success/durationSec`. Empty windows give `null`, not `NaN`. `percentile` is nearest-rank on a sorted copy (`latencyStats` sorts).
4. **Timeline, `MetricsCollector.timeline()`.** Buckets of `BUCKET_MS = 500` keyed by issue time. The live `tick` (drained on completion time every 500 ms) and the final timeline are therefore not identical series; the final timeline is the authoritative one.
5. **Recovery, `computeRecoveryTime(timeline, plan, baselineSuccessRate)`.** Threshold = 0.9 * baseline success rate. From the first bucket after the fault ends, find the first `i` where the 1-second window `[i, i+1]` and the next window `[i+1, i+2]` both have at least one request and `success/total >= threshold`. Result = `(i*500 - faultEndMs)/1000` seconds; `0` if the first window already passes; `null` if never. Resolution is 0.5 s and the answer is quantised to bucket starts.
6. **Run summary, `Orchestrator.buildRunResult`.** Pulls `/admin/state` counters from each service (`serviceCounters`), sums downstream counters (`retryAttempts`, `breakerRejections`, `bulkheadRejections`), computes `paymentAmplification = payment.received / order requests issued`, and `duplicateChargesPrevented = payment.idempotentReplays`.
7. **Comparison, `buildComparison` (`comparison.ts`).** `SPECS` lists 19 metrics with direction (`higherIsBetter`), tolerance (`abs`, `rel`). Per metric, `summarize` takes median/min/max across repeats; `verdictFor` returns `similar` if the median difference is within tolerance; `inconclusive` if it exceeds tolerance but (with >1 trial each) the min-max ranges overlap; otherwise `better`/`worse` according to `higherIsBetter`. For recovery time (`nullIsWorst`) a trial that never recovered counts as +infinity, so a majority of non-recovering trials yields `neverRecovered` instead of silently dropping them. Metrics with `higherIsBetter: null` (rejection rate, retries, breaker transitions, failure latency) always give `n/a`. The function then writes `conclusions`, `tradeoffs` and `caveats` from the numbers; caveats are always emitted (single trial, dropped requests, small sample, single host).

---

## 6. Fault injection

- **Decision, `FaultEngine.decide()`.** Latency first (`latencyMs` +/- uniform jitter, clamped at 0), then a `timeoutRate` draw (`hang`), then an `errorRate` draw (`error`). Draws use the seeded `rng`, reseeded by `ServiceBase` `/admin/reset` with `deriveSeed(seed, serviceName)`. Same seed + same request order gives the same pattern; request interleaving in a real run is not deterministic, so the pattern is statistically, not exactly, repeatable.
- **Hang, `FaultEngine.hang(registerClose)`.** Resolves on `hangMs` timer, on `res.on('close')` (client gave up), or on `clear()`/`releaseHung()`. Every parked request is in the `hung` set, so cleanup cannot leak timers or sockets. A released hang that still has an open socket gets `503 injected hang released`.
- **Admin API, `ServiceBase.mountAdmin` (`/admin/*`).** `POST /reset` (seed, pool, resilience; clears faults and counters, calls `resetState` and `applyResilience`), `POST /fault` (zod `faultSchema`, `.partial().strict()`), `DELETE /fault`, `GET /state` (pool, counters, breaker states), `GET /events?since=`, `POST /crash`. All behind `x-lab-token` compared with `timingSafeEqual` (length checked first).
- **Process crash, `ProcessServiceManager.crash`.** Clears the pending restart timer, sets `plannedDown`, `proc.kill('SIGKILL')` (uncatchable), and schedules `bringUp` after `downMs`. The child `exit` handler emits `crashed`; because `plannedDown` is set it does not start the supervisor's own restart. An unplanned exit is restarted after `500 ms * consecutiveFailures`, giving up after 5 consecutive failures. `bringUp` waits for `/health`, increments `restarts` and emits `restarted`.
- **Container crash (`RemoteServiceManager.crash`).** Calls `POST /admin/crash {downMs}` -> `ServiceBase` replies 202, then after 25 ms runs `defaultCrash(downMs)`: writes `now + downMs` to `CRASH_MARKER_FILE` and `process.exit(137)`. Docker's `restart: always` restarts the container; `runService.ts main()` reads the marker, deletes it and waits until that time (max 30 s) before listening, so clients see connection refused for the intended downtime. The marker lives in an anonymous volume (`/crash`) because the container filesystem is read-only and tmpfs would not survive a restart. In remote mode the `crashed`/`restarted` timeline events are not emitted by a process `exit` listener; only the health-monitor `service_health` events appear.
- **Not modelled:** a fault that commits the work and then fails the response ("commit then error"). Injected errors happen before the handler. The closest real case is a latency fault longer than the caller's timeout: the handler still commits later (this is what makes idempotency keys necessary).

---

## 7. Security and resource limits: where each is enforced

| Limit / protection | Where | Mechanism |
|---|---|---|
| Unknown or malformed experiment input | `control/validation.ts` `requestSchema` | zod `.strict()` on request, params, mechanisms, fault; unknown keys rejected; `scenarioId` is `z.enum(SCENARIO_IDS)` so no arbitrary targets or commands |
| Numeric ranges (rps, phase seconds, timeouts, retries, in-flight cap, repeats, crash downtime) | `paramsSchema(p)`, `mechanismsSchema(p)` | Bounds come from the active `LimitProfile` (`shared/scenarios.ts`: `LOCAL_LIMITS`, `PUBLIC_LIMITS`) |
| Total work per run / per experiment | `resolveExperiment` | `requests = ceil(baseRps*baselineSec + faultRps*faultSec + baseRps*recoverySec) <= maxRequestsPerRun`; `runSec <= maxRunSec`; `runCount * (runSec + RUN_OVERHEAD_SEC) <= maxExperimentSec` |
| Cross-field consistency | `resolveExperiment` | `minimumCalls <= windowSize`, `baseMs <= capMs`, `crashDownMs <= faultSec*1000` |
| One experiment at a time | `Orchestrator.start` | `this.active` check -> 409 |
| Memory guard | `Orchestrator.start` and tick timer | `Orchestrator.totalRssMb()` (control plane RSS plus the children's RSS read from `/proc` by `ProcessServiceManager.childrenRssMb`, Linux only) above `maxRssMb` refuses to start (503) or aborts the run; in Compose mode only the control plane is counted. Each child has a V8 heap cap (`childHeapMb`, `--max-old-space-size`, set in `spawnService`) |
| Run watchdog | `executeRun` | Abort after `runSec + 25 s` |
| Per-client abuse limit | `api.ts` `ClientLimiter` | `TokenBucket` per `req.ip` held in `LruCache<string, TokenBucket>(500)`; capacity = `startsPerMinute`, refill = `startsPerMinute/60` per second; applied to start, authorised cancel, reset and restart. `trust proxy` is 1 only when `TRUST_PROXY=1` (set in `render.yaml`) so `req.ip` is the real client behind Render and cannot be spoofed otherwise |
| Visitor isolation (public profile) | `Orchestrator.start` (issues `ownerToken`, keeps `sha256` in `ownerHashes`), `Orchestrator.verifyOwner`, `api.ts` (`isOperator`, `globalControlsAllowed`) | `POST /api/experiments` returns the capability once; `POST /api/experiments/:id/cancel` needs `x-experiment-token` (403 otherwise, checked before the throttle); `POST /api/reset` and `/api/services/:name/restart` return 403 unless `LimitProfile.globalControls` (local) or the operator sends `x-admin-token` (`LAB_ADMIN_TOKEN`). The web client keeps tokens in `localStorage` (`api/backend.ts`) and the UI adapts (`Clear view`, disabled restart) from `profile.globalControls` |
| SSE connection tracking | `api.ts` `/stream` handler | one idempotent `cleanup` on `res`/`req` `close`: clears both timers, unsubscribes the orchestrator listener, removes the client, deletes the per-IP entry at zero; per-address cap 6, global cap `maxSseClients`, slow clients dropped when `writableLength` exceeds 256 KiB; `streamStats()` exposes counts for tests |
| SSE connections | `api.ts` `/stream` | `maxSseClients` -> 503 |
| Request body sizes | `api.ts`, `serviceBase.ts` | `express.json` limits: 32 kb API, 4 kb register, 16 kb service routes and admin |
| Admin API of services | `ServiceBase.authorized` | `x-lab-token` + `timingSafeEqual`; services bind to loopback in process mode; compose puts them on an `internal: true` network with no published port |
| Service registration | `api.ts` `/internal/register` | Token check, name must be one of four, URL must match `^http:\/\/[\w.-]+:\d+$`. (The registry is informational: `ServiceManager.url()` does not read it) |
| SSRF by design | `ServiceManager.url`, `runLoad` `gatewayUrl` | Targets are the four service URLs allocated by the manager or read from fixed env vars; no user field names a host, port or path |
| Token handling | `config.ts` `loadSettings` | Required in remote mode; random 24 bytes in process mode; passed to children via env |
| Child process environment | `spawnService` | Explicit env object (PATH, ports, token, URLs), not a copy of `process.env` |
| Response hardening | `api.ts` | `x-powered-by` off, `nosniff`, `no-referrer`, `x-frame-options: DENY`; JSON error handler hides internals for 5xx |
| CSV formula injection | `report.ts` `csvCell` | Text cells starting with `= + - @` get a leading `'`; commas/quotes/newlines are quoted. Only strings are touched; numbers pass through |
| Container hardening | `docker-compose.yml` | `read_only`, `cap_drop: ALL`, `no-new-privileges`, `mem_limit`, non-root user (`Dockerfile`) |
| Bounded server state | `LruCache`, `ExperimentStore` | Idempotency stores 5000, caches 500, orders pending list 1000, breaker log 500, stored experiments `maxStoredExperiments` |

---

## 8. Frontend map

```mermaid
flowchart TD
  M[main.tsx] --> APP[App.tsx: LabProvider, CompareParamsProvider, Shell with hash routing]
  APP --> LAB[api/lab.tsx LabProvider: config, health, progress, live ticks and events, experiment list]
  LAB -->|backend.subscribe| BE[api/backend.ts: backend = __STATIC__ ? StaticBackend : LiveBackend]
  BE -->|live| API[/api/* REST and /api/stream SSE/]
  BE -->|static| REC[recorded/*.json replay at 4x]
  APP --> PAGES[pages: Overview, Lab, Demo, Compare, Topology, Docs]
  PAGES -->|useLab| LAB
  PAGES -->|backend.startExperiment etc| BE
  PAGES --> COMP[components: charts.tsx, LiveRuns.tsx, ServiceCard.tsx, ui.tsx]
```

- **`api/backend.ts`.** The `Backend` interface is the only thing pages talk to for commands. `LiveBackend` uses `fetch` for REST and `EventSource('/api/stream')` with a 2 s reconnect; it parses the named SSE events (`hello`, `progress`, `tick`, `event`, `health`, `experiment_done`). `StaticBackend` (GitHub Pages) loads `recorded/index.json` and per-scenario JSON, and `startExperiment` replays recorded timelines through the same event types at 4x speed. Which one is used is decided at build time by Vite `define: { __STATIC__ }` (`vite.config.ts`, mode `static`). `build:static` runs `scripts/sync-recorded.mjs` first (copies `benchmarks/results/*.json`).
- **Server code reused in the browser.** `vite.config.ts` aliases `@shared` and `@server`. `StaticBackend` imports `summarize` (`control/store.ts`) and `toCsv` (`control/report.ts`), so those two files must stay free of Node-only imports.
- **`api/lab.tsx`.** One context. Reducer-style `onEvent`: `health` replaces the array, `progress` sets stage and resets live buffers when the experiment id changes, `tick` appends to a per-run list (capped at 600), `event` appends to the timeline list (capped at 300), `experiment_done` refetches the list. `running` is `progress?.status === 'running'`.
- **Pages.** `Lab.tsx` (form seeded from `config.scenarios`, builds the `ExperimentRequest`, shows server validation errors, live charts), `Demo.tsx` (one-click payment-outage compare, then takeaways), `Compare.tsx` (loads one `ExperimentResult`, renders `comparison`, download JSON/CSV through `backend.report`), `Topology.tsx` (React Flow graph over `health`, restart button), `Overview.tsx`, `Docs.tsx`.
- **`components/charts.tsx`.** Recharts wrappers: `ThroughputChart`, `LatencyChart`, `ConcurrencyChart`, `GroupedBars`, `OutcomeShareBars`, `OverlayTimeline`, shared `OUTCOME_COLORS` and `phaseBands` (shaded baseline/fault/recovery). All take `TimelinePoint[]` from `shared/types.ts`.
- **Routing.** Hash routing (`useHash` in `App.tsx`), so GitHub Pages needs no rewrites. `lib/route.tsx` carries which experiment `Compare` opens.

---

## 9. Where to change things

| I want to... | Change | Notes |
|---|---|---|
| Add or change a resilience algorithm | `server/src/resilience/*.ts`, wire in `resilientClient.ts` (`call`/`callWithRetries`) | Add a unit test beside the existing ones |
| Add a mechanism toggle | `shared/types.ts` (`MechanismSettings`, `DownstreamPolicy`), `shared/scenarios.ts` (both `*_BASE`), `resilience/config.ts`, `control/validation.ts` (`mechanismsSchema`), `web/src/pages/Lab.tsx` (form) | The zod schema is `.strict()`: forgetting it makes the field rejected |
| Add a scenario | `shared/scenarios.ts` `SCENARIOS`, `ScenarioId` in `types.ts`, `SCENARIO_IDS` in `validation.ts` | Check `validation.test.ts` "accepts every built-in scenario" |
| Change service capacity | `DEFAULT_POOLS` or a scenario's `pools` in `scenarios.ts` | `resolvePools` applies `loadScale` |
| Change limits | `LOCAL_LIMITS` / `PUBLIC_LIMITS` in `scenarios.ts` | Enforced in `validation.ts`, `api.ts`, `orchestrator.ts` |
| Add a fault type | `FaultConfig`/`NO_FAULT` in `types.ts`, `FaultEngine.decide`, `faultSchema` in `serviceBase.ts`, `paramsSchema.fault` if user-settable | Extend `faultEngine.test.ts` |
| Add a service-side behaviour | `services/*.ts` (extend `ServiceBase`, register with `this.route`) | Override `resetState`, `extraCounters` |
| Add an outcome class | `Outcome`/`OUTCOMES`/`OutcomeCounts` in `types.ts`, `classify`, `emptyCounts`, `windowStats`, `drainInterval`, `timeline`, `report.ts`, charts | Many touch points; run `typecheck` |
| Add a metric | `WindowStats` or `RunResult` in `types.ts`, compute in `metrics.ts`/`buildRunResult`, add a `MetricSpec` in `comparison.ts`, text in `METRIC_DEFINITIONS` | CSV and UI are separate edits |
| Change recovery definition | `computeRecoveryTime` and the text in `METRIC_DEFINITIONS` `recovery` | Update `metrics.test.ts` |
| Change a percentile | `latencyStats`, `LatencyStats` type, `report.ts` column, UI | `percentile` already takes any p in (0, 100] |
| Add a REST endpoint | `control/api.ts` `api` router; add to `Backend` and `LiveBackend` if the UI needs it | Apply `ClientLimiter` if state-changing |
| Change report format | `control/report.ts` `toCsv`, `phaseRows` | `validation.test.ts` "CSV report" |
| Change deployment limits | `render.yaml`, `Dockerfile`, `docker-compose.yml`, `loadSettings` | `childHeapMb` is derived in `config.ts` |
| Change how services are launched | `ProcessServiceManager.spawnService` / `RemoteServiceManager` | Keep the explicit env whitelist |
| Add a page | `web/src/pages/`, add to `NAV` and the `switch` in `App.tsx` | Add an e2e check |

---

## 10. Testing map

Run commands (do not run during a benchmark): `npm run test:unit`, `npm run test:integration`, `npm run test:e2e`, `npm run verify` (everything).

| Behaviour | Proven by |
|---|---|
| Breaker thresholds, minimum calls, half-open probe limit, close/reopen, sliding window aging, config validation, and generation-aware stale outcomes (stale successful/failed probes, stale closed-state outcomes, reset, multiple recovery cycles; injected clock) | `server/test/unit/circuitBreaker.test.ts` |
| Comparison verdicts: never-recovered trials, `inconclusive` vs `similar` vs `better/worse`, counter merging after a crash | `server/test/unit/comparison.test.ts` |
| Public isolation (unrelated visitor cannot cancel, reset or restart; owner and operator can) and SSE cleanup (clients, timers, listeners, per-IP entries) | `server/test/integration/isolation-and-streams.test.ts`, `e2e/public.isolation.spec.ts` |
| Backoff doubling and cap, full-jitter bounds, seed reproducibility, no overflow, retry eligibility (POST needs key), retryable kinds, `RetryBudget` cap | `server/test/unit/backoff.test.ts` |
| Bulkhead limit under contention, fail-fast, FIFO handover, queue timeout, idempotent release, `WorkPool` overload, LRU eviction | `server/test/unit/bulkhead.test.ts` |
| Token bucket burst, refill, capacity ceiling, atomic `tryRemove(n)`, long-run rate (injected clock) | `server/test/unit/tokenBucket.test.ts` |
| Fault engine determinism by seed, latency bounds, `clear()` releases hung requests, release on disconnect | `server/test/unit/faultEngine.test.ts` |
| Percentile definition, window stats separation (rejected never success), rates, classify mapping, phase assignment, timeline partition, recovery time cases | `server/test/unit/metrics.test.ts` |
| Whole `ResilientClient` flow with a scripted fake `fetch`: retries, key forwarding, timeouts, backoff timing, budget, breaker, bulkhead, remote rejection marker | `server/test/unit/resilientClient.test.ts` |
| Input validation, limits for local and public profiles, scaling, CSV injection and escaping | `server/test/unit/validation.test.ts` |
| Four real processes, request through gateway->order->catalog+payment, idempotent replay, no double charge, admin token, fault injection, hung-request release, capacity/queueing, process kill + restart + health monitoring, registry | `server/test/integration/services.test.ts` |
| Mechanisms inside live services: exact retry counts at payment, safe retries, timeout enforcement, breaker lifecycle, deferred payment, stale cache, gateway 429, bulkhead isolation | `server/test/integration/resilience-live.test.ts` |
| Paired experiment end to end, exact metric bookkeeping, no-fault run, crash scenario, cancel/cleanup, second experiment refused, reset, API validation, registration endpoint, SSE stream | `server/test/integration/experiments.test.ts` |
| Public profile limits and per-client start rate limit | `server/test/integration/public-limits.test.ts` |
| UI against the production build: pages render, topology restart, connection-loss banner, phone viewport, docs sections | `e2e/live.app.spec.ts` |
| UI runs a real experiment, live charts, report downloads, server-rejected input, cancel keeps services healthy, reset, guided demo | `e2e/live.experiment.spec.ts` |
| Lint, typecheck, all tests, build, e2e, one-scenario benchmark smoke, compose smoke | `.github/workflows/ci.yml` |

Design note for tests: time-dependent algorithms take a `Clock` (`CircuitBreaker`, `TokenBucket`) so unit tests advance time by assignment; randomness takes an `Rng` (`mulberry32`); `ResilientClient` takes `fetchImpl`. Integration tests use real timers and real processes (vitest `fileParallelism: false`, `pool: 'forks'`) so timing assertions use generous bounds.
