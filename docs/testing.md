# Testing

## How we test timing

`mise run check` must pass on a saturated machine: parallel agents, Docker builds and slow CI
runners push the load average past 40 on 16 cores, and a thread can then wait seconds for a CPU.
So a test in the gate never passes or fails on how fast the machine is. Latency is measured
separately.

**1. Assert the mechanism, not the speed.** Say _what_ stopped an execution, not how quickly it
stopped:

- the typed outcome (`UnavailableKind::Timeout`, `Cancelled`, `LimitExceeded`; `BudgetExceeded::WallTime`
  vs `CpuTime`; `Exit::TimedOut`)
- the fault detail (`"wall-clock deadline exceeded"` from the epoch callback vs
  `"instruction budget (fuel) exhausted"`)
- fuel consumed, cache hit/miss counters, which requests reached a fake

When a test must show that bound A fired and not bound B, make B unreachable within the test.
For example, set the per-guard deadline to 60 s and the hook budget to 100 ms. Then finishing at
all proves that A fired.

**2. Bound wall time only by "not hung".** Use one ceiling per suite: `NOT_HUNG` (30 s) in
`crates/runtime/tests/timing` and `crates/build-worker/tests/support`, and `NOT_HUNG_MS` plus
vitest's `testTimeout` (30 s) in TypeScript. Load never reaches it, and a hang still fails with a
message. Lower bounds stay ("never stopped before its deadline"), because load only makes things
slower. A CPU-cost claim uses CPU time (`timing::process_cpu_time`), not wall time. Set timers a
test is not about beyond reach. Runtime tests use `engine_config()` (the compile probe's wall
clock is 300 s; the CPU and memory budgets still bind) and `test_options()` (60 s connection and
request timers, 10 s sandbox deadline). A test about one of these timers sets it itself.

**3. Control time where the code computes it.** The server SDK measures every deadline with
`deadlineClock()` (`packages/server-sdk/src/clock.ts`): guard and runtime-call deadlines, the
warm-up bound, health and resource/action timeouts. Production always uses the system clock. In
vitest, `test-setup.ts` installs a `ManualClock` (`test-clock.ts`) before every test, so a deadline
expires only when the test calls `deadlines().advance(ms)`. A timeout test:

1. holds the slow side behind a promise (`deferred()`): a fake runtime reply, a resource, an
   action's `run`
2. waits until that side is reached
3. advances past the deadline, then asserts the typed outcome

Pin the exact deadline where it is cheap: the timer is still armed at `deadline - 1` and fires at
`deadline`. In Rust, pass a deadline: `GuardModule::run(.., deadline, ..)` and
`evaluate_guard_with(.., Some(deadline))`.

**4. Synchronize; don't sleep.** Wait for an explicit signal before acting: a fake reports that a
request arrived, a stub build reports that it started, a flood of spinning evaluations reports that
it saturated its tenant (`common::Flood`). Never assume a fixed sleep was long enough. A sleep is
fine only where load can make the test pass vacuously but never fail it (for example, "still
blocked after 200 ms").

**5. Latency claims go to the strict timing suite.** Bounds such as "a spinning guard is stopped
within 1 s", "the first guard call of a fresh process fits 100 ms" or "a cache hit is 4x cheaper
than a compile" live in:

- Rust: `strict_timing_*` twins, `#[ignore]`d in the gate. Each shares its body with the default
  test and keeps the original bound.
- TypeScript: `[strict timing]` tests (`it.runIf(STRICT_TIMING)`, with `useRealDeadlines()`) and
  `wallBound(ms)`. In the strict suite `wallBound(ms)` is `ms`; in the gate it is `NOT_HUNG_MS`.

Run the suite on a quiet machine:

```sh
mise run test:timing   # strict_timing_* (nextest profile `timing`, serial), then vitest serially with ADAPTIVE_STRICT_TIMING=1
```

Throughput and latency percentiles stay in `mise run bench:sandbox` and
`mise run bench:guard-e2e` (`docs/phase2/latency.md`).
