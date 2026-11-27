# Algorithms

All resilience algorithms are implemented in `server/src/resilience/` without third-party resilience libraries. Time-dependent code takes an injectable clock (`Clock`) so tests are deterministic.

## Token bucket (`tokenBucket.ts`)

State: `tokens`, `last` timestamp. Parameters: `capacity` (burst), `refillPerSec` (sustained rate).

```
refill():  tokens = min(capacity, tokens + (now - last) * refillPerSec); last = now
tryRemove(n): refill(); if tokens >= n: tokens -= n; return true; else return false
```

O(1) time and space, no timers. Admitted rate converges to `refillPerSec`; bursts up to `capacity` pass. Used at the gateway ingress (429 + `x-rejected-by: rate_limiter`) and per client for the control API.

## Circuit breaker (`circuitBreaker.ts`)

```mermaid
stateDiagram-v2
  [*] --> closed
  closed --> open: failures/calls >= threshold with >= minimumCalls recorded
  open --> half_open: openMs elapsed (checked lazily on next call)
  half_open --> closed: halfOpenSuccessThreshold probe successes (window cleared)
  half_open --> open: any probe failure (timer restarts)
```

- Window: ring buffer of the last `windowSize` outcomes plus a running failure count. `tryAcquire`, `recordSuccess`, `recordFailure`, `getState` and every transition are O(1); memory is O(windowSize), allocated once. Closing the breaker resets the window in O(1) by zeroing `ringPos`, `ringCount` and `failures` rather than refilling the array: slot contents are only read when the window is full, and a full window means every slot has been rewritten since the reset.
- Failures: timeout, connection error, 5xx, or a downstream rejection marker. 4xx responses are not failures.
- Half-open admits at most `halfOpenMaxCalls` concurrent probes.
- **Generations.** The breaker keeps a generation counter that advances on *every* state transition and on `reset()`. `tryAcquire()` stamps each permit with the generation it was issued in, and `recordSuccess`/`recordFailure` ignore any permit whose generation is not the current one. This closes two races: (1) a slow half-open probe from an earlier cycle completing after the breaker re-opened and entered a new half-open cycle can no longer close it, re-open it, or free/consume one of the new cycle's probe slots; (2) a closed-state call that outlives a whole open/half-open/closed cycle can no longer add its outcome to the new sliding window. Tests: `server/test/unit/circuitBreaker.test.ts`, section "generations (stale outcomes)", deterministic via the injected clock.
- The open to half-open transition is evaluated lazily on `tryAcquire`/`getState`, so no timers are needed and tests can drive time.

## Exponential backoff with jitter (`backoff.ts`)

```
ceiling(k) = min(capMs, baseMs * 2^k)          k = 0 for the first retry
full jitter: delay = uniform(0, ceiling(k))    none: delay = ceiling(k)
```

Full jitter decorrelates clients that failed together. The RNG is seeded per run (`mulberry32`, sub-seeds via `deriveSeed`), so retry timing is reproducible for a given seed.

## Retry eligibility and budget (`backoff.ts`, `resilientClient.ts`)

A retry happens only if all hold:

1. the request is eligible: idempotent method (GET, HEAD, PUT, DELETE, OPTIONS) **or** it carries an `Idempotency-Key` that the receiving service honours;
2. the failure is transient: timeout, connection error, 5xx (never 4xx, never an open breaker or full bulkhead, never a downstream rejection);
3. attempts remain (`maxRetries`);
4. the **retry budget** has a token: each first attempt deposits `ratio` tokens, each retry withdraws 1 (bounded balance). This caps retries at roughly `ratio` of traffic regardless of failure rate and is what stops retry storms.

## Idempotency (`services/payment.ts`, `services/order.ts`)

`POST /charge` and `POST /orders` require an `Idempotency-Key`. The first result for a key is stored in a bounded LRU (`lru.ts`, `Map` insertion order, O(1) average) and replayed for duplicates, with `x-idempotent-replay: true`. The check-and-commit in payment has no `await` between lookup and store, so concurrent duplicates cannot both commit. Integration tests assert exactly one committed charge under retries and under four concurrent duplicates.

## Bulkhead (`bulkhead.ts`)

A semaphore with an optional bounded FIFO wait queue. Admitting or rejecting immediately is O(1); with `maxQueue = 0` (every built-in scenario) an over-limit call is rejected at once and no queue exists. With a queue, enqueueing is an amortised O(1) `push`, but handing a slot to the next waiter uses `Array.shift()` (O(q) worst case in V8, fast for the small bounded queues used here) and removing a timed-out waiter uses `indexOf` + `splice` (O(q)). A slot is handed directly to the next waiter on release, so the active count never overshoots. It wraps the whole call including retries and backoff sleeps, so retries cannot raise concurrency above the limit. `WorkPool` uses the same mechanics to model service capacity.

## Timeouts (`resilientClient.ts`)

Every attempt uses `AbortSignal.timeout(timeoutMs)`; the deadline covers connect, headers and body. Gateway-to-order uses a longer deadline than the order service's own downstream deadlines. There is no deadline propagation: abandoned upstream work continues (documented limitation).

## Graceful degradation

- Gateway: on catalog failure, serve the last good body from a bounded cache with `x-degraded: stale-cache` (only if cached, otherwise fail honestly).
- Order: on payment failure, accept as `pending_payment` (202, `x-degraded: payment-deferred`); on catalog failure, use the last known price (`stale-price`).
- Degraded responses are a separate outcome class and never count as success.

## Fault injection (`faults/faultEngine.ts`)

Per request, in order: added latency (`latencyMs` +/- `latencyJitterMs`, held inside the worker slot), then with probability `timeoutRate` the request is parked (hang) until `hangMs`, client disconnect or `clear()`, else with probability `errorRate` an HTTP error (optionally after the normal service time with `errorAfterWork`). Randomness is seeded. `clear()` removes all faults and releases every hung request. Process crashes are real: `SIGKILL` in process mode, process exit plus restart policy in Compose mode.

## Metrics (`control/metrics.ts`)

- Percentiles: nearest-rank on sorted raw samples, `rank = ceil(p/100 * n)`; O(n log n) per window. Sample counts are capped by the request limit, so exact percentiles are affordable.
- Outcome classification (`classify`): 429 -> rate_limited; `x-rejected-by` breaker/bulkhead -> rejected; 504 -> timeout; 2xx with `x-degraded` -> degraded; 2xx -> success; otherwise failed. Client deadline expiry -> timeout.
- Recovery time: from the end of the fault phase, the first 1-second window (two 0.5 s buckets) such that it and the next window both contain requests and reach >= 90% of the baseline strict success rate. 0 if never degraded, null if never recovered.

## Load generation (`control/loadGenerator.ts`)

Open-loop: requests are issued by schedule (`floor(elapsed * rps) - issued` per 5 ms tick), independent of response time, which avoids coordinated omission. A bounded `maxInFlight` protects the generator; requests that cannot be sent are counted as `client_dropped` and reported, never hidden. Item choice and request mix use a seeded RNG, with 80% of reads on 20 hot items so the stale-cache fallback has realistic hit rates.

## Complexity (audited against the code)

`q` = queue length, `W` = window size, `n` = number of samples, `L` = breaker log length (at most 500), `h` = hung requests, `R` = trials, `M` = metrics.

| Operation | Time | Space | Notes |
|---|---|---|---|
| `TokenBucket.tryRemove` / `available` | O(1) | O(1) | lazy refill, no timers |
| `CircuitBreaker` acquire / record / state / transition / reset | O(1) | O(W) once | window reset zeroes counters; the ring is never refilled |
| `RetryBudget`, `backoffDelayMs`, eligibility checks | O(1) | O(1) | |
| `Bulkhead.acquire` admit or reject | O(1) | O(1) | |
| `Bulkhead` enqueue | O(1) amortised | O(q) | `Array.push` |
| `Bulkhead` / `WorkPool` release with waiters | O(q) worst case | | `Array.shift`; O(1) in practice for small q, a deque would make it strict O(1) |
| `Bulkhead` queue-timeout removal | O(q) | | `indexOf` + `splice` |
| `LruCache.get` / `set` | O(1) average | O(max entries) | `Map` hash operations; `get` is delete + set; eviction takes `keys().next()` |
| `FaultEngine.decide` | O(1) | O(1) | |
| `FaultEngine.releaseHung` / `clear` | O(h) | | one callback per hung request |
| `ServiceBase` breaker-event log append / read since `seq` | O(1) / O(L) | O(L) | `filter` over at most 500 entries; trimming uses `splice` (O(L)) |
| `percentile` on sorted input | O(1) | O(1) | |
| `latencyStats`, `windowStats` | O(n log n) | O(n) | copy + sort per latency population |
| `computeRecoveryTime` | O(buckets) | O(1) | linear scan |
| `buildComparison` | O(M R log R) | O(M R) | medians sort R values per metric |
| `ExperimentStore.add` eviction / `list` | O(N) | | N <= 30 stored experiments (`find` / reverse of the map) |

The queue sizes, window sizes and store sizes are all bounded by validated limits, which is why the O(q) and O(L) terms are small constants in practice, but they are not O(1) and are not described as such.
