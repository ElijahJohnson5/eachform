# Phase 0 sandbox spike: TypeScript guard → WASM → Rust host (WP-B)

**Result:** the spike works. TypeScript guards compile to WASM with the Extism JS PDK, and a Rust host
built **directly on Wasmtime 51** enforces every limit in the test matrix with hostile guests. The
**Extism host SDK** (1.41.0) was evaluated first and does **not** meet the matrix: it exposes the real
clock and entropy to `extism-js` guests, and one tenant's timeout or cancel interrupts other tenants'
calls of the same module. Warm latency is about 1 ms p95 for one guard, far under the targets.
Decision recorded in [ADR-0004](../adr/0004-guard-abi.md) (tentative until the WP-B-R review).

Everything below was run on 2026-12-02 in the `wp/b-sandbox-spike` worktree. "Verified" means an
automated test or benchmark in this branch shows it; "assumed" is called out.

## 1. Toolchain (pinned)

| Tool               | Version                                                           | Pinned in                                                                          |
| ------------------ | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| extism-js (JS PDK) | 1.7.0 release (binary reports `1.6.1`)                            | `mise.toml` `github:extism/js-pdk`, sha256 per platform in `mise.lock`             |
| Binaryen           | version_133 (`wasm-merge`, `wasm-opt`)                            | `mise.toml` `github:WebAssembly/binaryen`, `mise.lock`                             |
| wasm-tools         | 1.263.0 (inspection only)                                         | `mise.toml` `aqua:bytecodealliance/wasm-tools`, `mise.lock` (+ GitHub attestation) |
| esbuild            | 0.28.2 (postinstall denied)                                       | pnpm catalog                                                                       |
| Wasmtime           | =51.0.0, features `cranelift, parallel-compilation, runtime, std` | root `Cargo.toml`                                                                  |
| Extism Rust SDK    | =1.41.0 (comparison only, optional feature)                       | root `Cargo.toml`                                                                  |
| Rust / Node        | 1.100.1 / 26.14.0                                                 | `rust-toolchain.toml` / `mise.toml`                                                |

Commands:

```sh
mise install                    # installs extism-js, binaryen, wasm-tools (checksums from mise.lock)
mise run guests:build           # TS guards -> target/guests/*.wasm (rust:test depends on it)
mise run check                  # includes the sandbox matrix
mise run bench:sandbox          # benchmark (BENCH_SECONDS=20 by default)
mise run sandbox:extism-comparison   # Extism host evaluation (optional feature)
```

Build pipeline (`packages/guest-sdk/src/build/`): esbuild bundles the guard plus guest glue into one
ES2020 CommonJS file (what QuickJS-ng accepts); imports are restricted to `@adaptive/guest` and
relative files, resolved explicitly so nothing comes from `node_modules`. Then `extism-js` produces a
Wizer-initialised module of ~2.49 MB with 38 initial pages (2.38 MiB) of linear memory. Compile time
is ~0.8 s per guard.

Findings about the toolchain:

- **Not reproducible.** Two `extism-js` builds of the same input differ in ~1.1 MB of bytes (Wizer
  snapshot state). A digest identifies a build, not a source; approval must bind to the artifact.
- **Top-level guard code runs at build time**, inside Wizer, with real WASI (clock, entropy). Values
  computed at module scope are baked into the artifact. The build plane must sandbox the compiler.
- `Math.random` is callable at runtime but replays the PRNG state snapshotted at build time
  (verified: same value on every fresh instance). It is deterministic, not an entropy source.
- An unrelated `.pnp.cjs` (Yarn Plug'n'Play) in a parent directory of this machine broke esbuild's
  default resolution; the bundler now resolves `@adaptive/guest` explicitly.

## 2. Guard ABI

| Item     | Contract                                                                                                                                                                                                                                      |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exports  | `evaluate: () -> i32` and `memory`. Anything else is ignored; missing or mistyped exports fail verification.                                                                                                                                  |
| Input    | Host validates the envelope with `adaptive-protocol` (`guard-envelope`: ≤ 64 KiB and depth 32 before parsing, then I-JSON parse and schema) and passes an RFC 8785 **re-serialized** copy through the kernel's `input_length`/`input_load_*`. |
| Output   | One `output_set` of ≤ 16 KiB, decoded as a protocol `guard-result` (depth 4, object only, `allowed` boolean, optional `reasonCode`/`message`, no `null` optionals, no unknown fields).                                                        |
| Success  | `evaluate` returns 0, no `error_set`, an output was set. Any other path is `unavailable`, never `allowed`.                                                                                                                                    |
| Imports  | Exactly 37 functions (25 `extism:host/env`, 12 `wasi_snapshot_preview1`), listed in `crates/runtime/src/sandbox/imports.rs`. Anything else (including imported memory/tables/globals) fails verification.                                     |
| Features | MVP + bulk memory, multi-value, sign-ext, sat-float-to-int. SIMD, threads/shared memory, reference types, GC, memory64, multi-memory, exceptions, tail calls disabled. NaNs canonicalised.                                                    |

Why re-serialize the envelope: host and guest parsers can read the same bytes differently (serde's
derived deserializers accepted a struct written as a JSON array during the spike; the protocol parser
keeps the last of duplicate members, and normalizes `5.0e5` to `500000`). The guest only ever sees
what the host validated.

Guest-side API (`@adaptive/guest`): `defineGuard<Input>((envelope) => GuardResult)`; the module
exports it as `guard`. The glue checks the result before emitting it (author feedback only; the host
re-checks). Example: `examples/features/installation-compliance/hooks/before-complete.ts`.

## 3. Which mechanism enforces each budget

| Budget              | Default                                     | Mechanism (Wasmtime host)                                                                                                                 | Verified by                                                                          |
| ------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Input size          | 64 KiB                                      | Length check before parsing; guest never instantiated                                                                                     | `oversize_input_rejected_before_execution` (65536 accepted, 65537 rejected)          |
| Output size         | 16 KiB                                      | Kernel traps at `output_set`; strict parse re-checks                                                                                      | `oversize_output_rejected_at_output_set`, `oversize_output_rejected_from_typescript` |
| CPU (deterministic) | 500M fuel (~20 ms here)                     | Wasmtime fuel (`consume_fuel`), `Trap::OutOfFuel` → `timeout`; host calls charged 1,000 + 1/byte (H1b)                                    | `timeout_fuel_exhaustion` (30 s deadline, stopped by fuel)                           |
| Wall clock          | 50 ms/guard, 100 ms/hook                    | Epoch interruption: 1 ms ticker thread, per-store deadline and cancel flag checked in the epoch callback; covers instantiation too        | `timeout_wasm_tight_loop_epoch_only` (fuel off), `timeout_in_start_function`         |
| Linear memory       | 32 MiB                                      | `ResourceLimiter`: growth past the limit returns an error, so `memory.grow` **traps** (QuickJS cannot catch OOM); 1 memory/table/instance | `memory_*` tests (array, buffer, `memory.grow`, 64 MiB initial)                      |
| Host kernel buffer  | 1 MiB                                       | Arena cap in `kernel.rs`; 64 B minimum charge per block (H1b)                                                                             | `memory_kernel_alloc_flood_hits_limit`                                               |
| Wasm stack          | 512 KiB                                     | `max_wasm_stack`, on 4 MiB worker threads (H1b)                                                                                           | `trap_stack_overflow`                                                                |
| Cancellation        | —                                           | `CancelToken` checked in the epoch callback (≤ 1 tick) and while queued                                                                   | `cancel_running_evaluation`, `cancel_before_start_never_runs_guest`                  |
| Concurrency         | available parallelism (16), half per tenant | Worker pool with per-tenant caps and round-robin (H1b); queue time counts against the deadline                                            | `concurrency_admission_bounds_parallel_executions`                                   |
| Guards per hook     | 8                                           | `evaluate_hook` → `limit_exceeded`                                                                                                        | `hook_guard_count_and_total_budget_enforced`                                         |
| Reasons per hook    | 8 (schema max 32)                           | `evaluate_hook` truncation                                                                                                                | `hook_deny_wins_in_stable_feature_order`                                             |

Memory per instance: the guest's linear memory is 2.38 MiB for the reference guard (38 pages,
unchanged by evaluation), well inside 32 MiB; the kernel buffer used 109 bytes. Compiled code is
shared per module. Peak process RSS for the whole benchmark (3 engines, 4 modules, 16 concurrent
instances) was ~300–340 MiB; per-instance RSS was not isolated (assumed dominated by the touched
pages of the 2.38 MiB memory image).

## 4. Test matrix

All Wasmtime-host tests pass in `mise run check` (`crates/runtime/tests/sandbox_matrix.rs`, 42 tests
at the spike, 44 after WP-B2, plus unit tests and the shared-fixture test; see §9). "Guest" says how the hostile case is written: **TS** = TypeScript compiled with the
real toolchain (`hostile.ts` modes or `defineGuard` guards), **WAT** = inline WebAssembly text.

| Case                                                                                   | Guest    | Wasmtime host (chosen)                                                                                             | Extism host 1.41.0                                      |
| -------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| Allow (500000 boundary, standard, evidenced)                                           | TS       | **pass**                                                                                                           | pass                                                    |
| Deny (500001 boundary, first failing reason)                                           | TS       | **pass**                                                                                                           | pass                                                    |
| Invalid envelope (unknown field, protocol, traceId, array form)                        | —        | **pass** (`invalid_input`, guest not run)                                                                          | n/a (host concern)                                      |
| Invalid output (extra field, bad reasonCode, non-JSON, wrong type, long message, none) | TS       | **pass** (`invalid_output`)                                                                                        | n/a (host must parse)                                   |
| Trap: exception, `unreachable`, stack overflow, `proc_exit`                            | TS + WAT | **pass** (`trap`)                                                                                                  | not tested                                              |
| Infinite loop → timeout                                                                | TS + WAT | **pass**: epoch alone (fuel off), fuel alone (30 s deadline), start function                                       | pass (timeout, fuel)                                    |
| Memory flood → limit                                                                   | TS + WAT | **pass** (`limit_exceeded`, traps)                                                                                 | pass (`oom`)                                            |
| Oversize input > 64 KiB rejected before run                                            | TS       | **pass**                                                                                                           | n/a (host concern)                                      |
| Oversize output > 16 KiB rejected                                                      | TS + WAT | **pass**                                                                                                           | **NOT enforced** (17 KiB returned; host must check)     |
| Filesystem                                                                             | WAT      | **pass**: `path_open` etc. rejected at load; no preopens (`fd_prestat_get` EBADF); no stdin                        | assumed OK (no `allowed_paths`); not separately tested  |
| Network                                                                                | TS + WAT | **pass**: `http_request` traps; `sock_*` rejected at load                                                          | pass (error without `allowed_hosts`)                    |
| Clock / time                                                                           | TS + WAT | **pass**: `Date.now`, `performance.now`, direct `clock_time_get` trap                                              | **NOT enforced**: guest reads real host time            |
| Randomness                                                                             | TS + WAT | **pass**: `crypto.getRandomValues`, `randomUUID`, `random_get` trap; `Math.random` deterministic (build-time seed) | **NOT enforced**: real entropy, differs per call        |
| Environment                                                                            | TS + WAT | **pass**: empty environ; no `process`/`require`/`fs`/`Deno`/`Bun`/XHR/WebSocket                                    | not separately tested                                   |
| Vars / config (persistent state, host config)                                          | TS       | **pass**: `var_set` traps, `var_get`/`config_get` empty                                                            | not tested (fresh plugin per call)                      |
| Forbidden imports / bad signatures / disabled features                                 | WAT      | **pass**: rejected at load (`VerifyError`)                                                                         | n/a                                                     |
| Determinism, 1000 repeated calls                                                       | TS       | **pass**                                                                                                           | not determinism-safe (clock/entropy visible)            |
| No state leaks between instances/tenants                                               | TS       | **pass**: module-level counter always 1, 32 parallel tenants see only own input                                    | pass with a fresh plugin per call                       |
| Cancellation (running and before start)                                                | TS       | **pass** (≤ 1 ms tick)                                                                                             | works, but see next row                                 |
| Concurrent execution (32 parallel)                                                     | TS       | **pass**                                                                                                           | not separately tested                                   |
| Noisy neighbour: one tenant's timeout/cancel vs others on the same module              | TS       | **pass** (per-store deadlines)                                                                                     | **FAIL**: neighbour with a 10 s budget killed at ~50 ms |
| Multiple guards: deny wins, stable feature-id order, unavailable precedence            | TS       | **pass**                                                                                                           | n/a                                                     |

Extism evidence: `crates/runtime/tests/extism_comparison.rs` asserts the observed behaviour (8/8
pass, i.e. each gap reproduces). Root causes, from the 1.41.0 source: `CurrentPlugin::new` builds
`WasiCtxBuilder::new()` with default (real) clocks and RNG; extism-js output requires WASI
(`with_wasi(false)` cannot instantiate it); Extism host-function callbacks receive no handle to the
guest's linear memory, so WASI cannot be shimmed from outside; `timer.rs` calls
`engine.increment_epoch()` on timeout/cancel while every store runs with `set_epoch_deadline(1)`.

## 5. Benchmark

**Hardware (named development machine):** AMD Ryzen 7 9800X3D, 8 cores / 16 threads, 31 GiB RAM
(`free -g`), WSL2 kernel `6.18.58.1-microsoft-standard-WSL2`, Wasmtime 51.0.0, release profile
(`lto = "thin"`, `codegen-units = 1`). **Noise:** other agents were compiling on the same machine; load
average was 20.7 at the start of the final run and 3.8 at the end. Two earlier runs at load 25–60
are summarised below for spread. Re-run with `mise run bench:sandbox` on a quiet machine before
quoting these as baselines; a native-Linux run is still needed.

Harness: `crates/runtime/benches/guard_eval.rs`. Every evaluation uses a fresh store and instance;
"warm" means the module is already compiled and cached. Input alternates the 500000/500001 envelopes
(allow/deny). The 3-guard case is `evaluate_hook` over the reference guard, `deny-all` and
`allow-all`.

Final run (`BENCH_SECONDS=30`, default limits: fuel 500M, 50 ms/guard, 32 MiB):

| Scenario                                    | n    | p50 ms | p95 ms | p99 ms | max ms |
| ------------------------------------------- | ---- | ------ | ------ | ------ | ------ |
| Cold: verify + Cranelift compile (no cache) | 5    | 203.9  | 223.5  | 223.5  | 223.5  |
| Cold: first instantiate + call              | 5    | 1.24   | 1.36   | 1.36   | 1.36   |
| Warm, 1 guard, paced 50 rps, 30 s           | 1500 | 0.61   | 1.00   | 1.19   | 1.76   |
| Warm, 3 guards (hook), paced 50 rps, 30 s   | 1500 | 1.78   | 2.36   | 2.72   | 3.87   |
| Warm, 1 guard, unpaced, fuel on             | 2000 | 0.55   | 0.75   | 1.03   | 1.40   |
| Warm, 1 guard, unpaced, fuel off            | 2000 | 0.53   | 0.68   | 0.77   | 1.31   |
| 16 threads × 500, unpaced                   | 8000 | 3.18   | 5.51   | 7.01   | 11.32  |

- Throughput: ~1,800 evaluations/s single-threaded, ~4,900/s with 16 threads (0 unavailable).
- Engine creation 0.3 ms. Fuel used by the reference guard: 612,245. Fuel calibration: 500M fuel lasts
  20.1 ms in a JS busy loop (~24.8M fuel/ms). Fuel overhead is within run-to-run noise.
- Memory: 2.38 MiB guest linear memory per instance, 109-byte kernel buffer; process peak RSS 313 MiB
  for the whole benchmark.
- Earlier runs (load 25–60, fuel 200M): 1 guard paced p95 0.88–1.16 ms / p99 1.09–1.37 ms; 3 guards
  p99 3.0–3.1 ms; cold compile p50 298 ms.

Against the spec §5.3 targets:

| Target                                  | Measured                                        | Status                                                |
| --------------------------------------- | ----------------------------------------------- | ----------------------------------------------------- |
| Warm p95 < 25 ms at 50 rps              | 1.00 ms (1 guard), 2.36 ms (3 guards)           | met (WSL2, noisy)                                     |
| Warm p99 < 75 ms at 50 rps              | 1.19 ms (1 guard), 2.72 ms (3 guards)           | met (WSL2, noisy)                                     |
| 100 ms total guard budget including IPC | in-process only; IPC not measured               | runtime side met; IPC to be measured in Phase 1       |
| 32–64 MiB memory per instance           | 2.38 MiB used, limit 32 MiB enforced            | met                                                   |
| 64 KiB input / 16 KiB output            | enforced and tested at the exact boundaries     | met                                                   |
| Cold start                              | ~0.2–0.3 s compile per module, cached by digest | acceptable if compiled at activation, not per request |

The 16-thread p50 of 3.2 ms (vs 0.55 ms single-threaded) points at contention, most likely per-instance
`mmap`/`munmap` of the 2.4 MiB memory image plus the shared machine load. Wasmtime's pooling allocator is
the obvious next step if concurrent latency matters; it was not tried in this spike.

## 6. Known gaps and risks

- **Shared process.** All tenants run in one runtime process. A Wasmtime escape or crash affects
  everyone. Spec §11 asks for process termination where necessary and an independent review before
  untrusted execution; the WP-B-R review has not happened yet.
- **Wall clock is load-dependent.** With other jobs saturating all 16 CPUs, 50 ms deadlines produced
  spurious timeouts in the test suite. Fuel (deterministic) plus admission control makes this rare;
  the wall clock stays as a hard backstop. Tests that are not about timeouts use a 2 s deadline.
- **Fuel calibration is machine-specific** (~24M fuel/ms here). Fuel is a CPU _budget_, not a time.
- **Memory accounting** covers guest linear memory and the kernel buffer, not Wasmtime's per-store
  host allocations or JIT code (shared per module). Per-instance RSS was not isolated.
- **`Math.random`** is deterministic per artifact, not denied. Acceptable for a pure guard, but authors
  may be surprised.
- **Non-reproducible builds** and build-time execution of top-level code (see §1).
- **Envelope numbers** pass through `serde_json` (no arbitrary precision): at the spike `5.0e5` reached
  the guest as `500000.0` and integers above 2^53 lost precision. Since WP-B2 the guest gets RFC 8785
  numbers (`500000`), and the `job.beforeComplete` schema caps `valueCents` at 2^53 − 1; the envelope
  schema itself leaves `input` open, so other hooks need the same cap in their input schemas.
- **Side channels** (Spectre, timing) are out of scope for this spike.
- `GuardModule::run` is a public raw entry point (no envelope/result validation) used by tests and the
  benchmark; restrict it before production.

## 7. Deviations from `docs/plans/phase0-shared-contracts.md` and WP-C

**Resolved by WP-B2** (§9): the local types are gone and both extra kinds are in the protocol. The
spike-time notes are kept below as the record.

Local spike types live in `crates/runtime/src/sandbox/contract.rs` and `packages/guest-sdk/src/guard.ts`;
replace them with `adaptive_protocol::{GuardEnvelope, GuardResult, EvaluationOutcome,
UnavailableKind}` and `@adaptive/protocol` at integration. Already aligned with WP-C's merged schema:
`reasons` on every outcome (`[]` when allowed, earlier denials kept when unavailable), optional
`unavailable.feature` (omitted for call-level failures such as too many guards), required `traceId`,
32-hex `traceId` in the envelope, absent-not-null optionals, message ≤ 500 code points, precedence
unavailable > denied > allowed.

Remaining differences:

- Two extra `UnavailableKind`s: `invalid_input` (malformed envelope; WP-C has no kind for it — it could
  be a caller error instead of an outcome) and `cancelled` (caller abandoned the evaluation; could map
  to `timeout`).
- `not_verified` is never produced by `evaluate_*`: unverified modules cannot be constructed
  (`SandboxEngine::load` returns `VerifyError`). The caller maps a load failure to `not_verified`.
- Guard-result depth limit (4) is implicit: the strict struct parse rejects any nesting.

## 8. Recommendation

Continue with **direct Wasmtime + `extism-js` guests** for Phase 1, behind the narrow ABI above. Do not
use the Extism host SDK unless it gains configurable WASI clocks/RNG and per-plugin interruption (the
comparison tests will show it). Before external untrusted execution: run WP-B-R, repeat the benchmark
on native Linux, decide on process-level isolation per tenant tier, and re-run the matrix on every
Wasmtime or `extism-js` upgrade. The declarative-guard fallback is not needed now.

## 9. Integrated with protocol types (WP-B2)

The sandbox now uses the canonical protocol (`crates/protocol`, `packages/protocol`) instead of the
spike's local types.

- **Protocol:** `invalid_input` and `cancelled` were added to `UnavailableKind` (schema, Rust, TS,
  fixtures); see `protocol/README.md`.
- **Runtime** (`crates/runtime/src/sandbox/contract.rs`): the runtime's byte limit is checked on the
  raw envelope, then `adaptive_protocol::decode::<GuardEnvelope>` runs limits → parse → schema →
  semantic; the guest gets the RFC 8785 canonical form. Guest output goes through
  `decode::<GuardResult>`. Outcomes use `DenialReason`/`Unavailability` and convert to the typed
  `EvaluationOutcome` (`GuardOutcome::to_evaluation_outcome`). `Limits` defaults come from
  `protocol/documents.json`.
- **Guest SDK:** `GuardEnvelope`/`GuardResult`/`GuardContext`/`GuardActor` are readonly views of the
  `@adaptive/protocol` types, imported with `import type`. The esbuild guard bundles are
  byte-identical before and after (reference guard 4,981 bytes); a test asserts no Ajv, hashing or
  schema code reaches the guest.
- **Shared fixtures:** `crates/runtime/tests/reference_guard_fixtures.rs` runs the compiled reference
  guard against every case in `protocol/fixtures/guards/installation-compliance.json`; the hooks
  vitest suite uses the same file.

Behaviour changes against the spike:

| Case                                                | Spike                         | Now                                             |
| --------------------------------------------------- | ----------------------------- | ----------------------------------------------- |
| Envelope fails a schema rule (hook/semver/id/roles) | accepted unless shape/trace   | `invalid_input`                                 |
| Envelope nested deeper than 32                      | accepted (serde limit 128)    | `input_too_large` (protocol limits stage)       |
| Invalid or oversized envelope                       | attributed to the guard       | call-level (`unavailable.feature` omitted)      |
| Invalid envelope, no guards installed (hook)        | `allowed`                     | `invalid_input` (validated once, before guards) |
| Duplicate envelope, context or output fields        | rejected (serde struct)       | last value wins (protocol known gap)            |
| `5.0e5` in the envelope                             | guest sees `500000.0`         | guest sees `500000`                             |
| Guest output depth > 4                              | rejected (no nesting allowed) | rejected at the limits stage (`invalid_output`) |

Benchmark re-run after the switch (`mise run bench:sandbox`, `BENCH_SECONDS=20`, same machine, load
average ~2–3, another agent active): 1 guard paced p50/p95/p99 0.70/0.95/1.15 ms (spike 0.61/1.00/1.19),
3 guards 1.98/2.58/3.08 ms (spike 1.78/2.36/2.72), unpaced fuel on p50 0.57 ms (0.55), 16 threads p50
3.31 ms (3.18), cold compile p50 208 ms (204). Protocol schema validation and RFC 8785
re-serialization add roughly 0.1–0.2 ms at p50; well within noise of the targets.

## 10. Execution hardening (H1b)

Fixes for the WP-B-R findings on the execution path (`docs/phase0/sandbox-review.md`). Each
`review_f*` proof of concept now runs in `mise run check` as a regression test; further tests are in
`crates/runtime/tests/execution_hardening.rs` and the module unit tests.

| Finding                                            | Fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Residual risk                                                                                                                                                                                                           |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3 guest recursion aborts the host on a small stack | Guests run only on engine-owned worker threads with a fixed 4 MiB stack (`WORKER_STACK_BYTES`, 8x the 512 KiB wasm stack), spawned on demand, at most `max_concurrent`. Envelope validation (untrusted bytes; schema compilation on first use needs ~200 KiB of stack in debug) runs on a process-wide host pool with the same stack, one thread per CPU at most. The caller only waits, so every entry point is safe from any thread (tested cold from a 32 KiB thread). API unchanged and synchronous. | One extra thread hand-off per validation and per guard (see the benchmark below). Host pool is FIFO and not per tenant.                                                                                                 |
| 4 one tenant starves the others                    | The pool admits per tenant (`appId` + `tenantId` from the validated envelope): at most `max_concurrent_per_tenant` running (default half of `max_concurrent`, min 1), the rest wait in the tenant's FIFO; free workers serve tenants round-robin.                                                                                                                                                                                                                                                        | Fairness counts jobs, not CPU time. Many colluding tenants (or `max_concurrent` = 1) can still fill every worker; no queue-length cap or circuit breaker per tenant yet. Raw `GuardModule::run` calls share one bucket. |
| 6 kernel bookkeeping uncounted                     | Each block is charged its length rounded up to 16 B plus 48 B, so 1 MiB allows at most 16,384 blocks; the arena never reserves past the limit. `alloc(1)` flood: 38.9 MB → 0.6 MB peak RSS growth.                                                                                                                                                                                                                                                                                                       | Wasmtime's own per-store allocations are still unaccounted (§6).                                                                                                                                                        |
| 7 host calls barely metered                        | Every host function that returns to the guest charges 1,000 fuel plus 1 per byte zeroed/copied/scanned; out of fuel → `timeout`. Host-call loops now burn ~9M fuel/ms (was ~0.05M).                                                                                                                                                                                                                                                                                                                      | Constants are calibrated on one machine; in a debug build a host call costs ~2.5x its fuel in wasm-equivalent CPU (9M vs ~24M fuel/ms), so the wall clock can still fire first for host-call loops there.               |
| 9 equal feature ids ordered by input               | Hook order is total: feature id, then module digest (`hook_order`).                                                                                                                                                                                                                                                                                                                                                                                                                                      | None (same id and digest = same code).                                                                                                                                                                                  |
| 10 unvalidated `Limits` panic                      | `Limits::validate` / `EngineConfig::validate` with documented `*_RANGE`s return a typed `LimitsError`; every entry point answers out-of-range limits with a call-level `limit_exceeded`; `SandboxEngine::new` fails with the error. Deadlines use `checked_add`.                                                                                                                                                                                                                                         | Fields stay public (struct-update syntax); validation happens on every call instead.                                                                                                                                    |
| 11 `error_set` out of range ignored                | Any non-zero `error_set` offset makes the outcome `trap`.                                                                                                                                                                                                                                                                                                                                                                                                                                                | —                                                                                                                                                                                                                       |
| 13 (runtime) raw guest text in `detail`            | `sanitize_detail`: control (C0/C1, so ANSI), bidi and invisible format characters escaped as `\u{…}`, bounded to 1,024 bytes, idempotent; applied wherever a detail is created.                                                                                                                                                                                                                                                                                                                          | The wire `message` is H3's (protocol schema).                                                                                                                                                                           |

New configuration: `EngineConfig::max_concurrent_per_tenant: Option<usize>` (default `None` = half of
`max_concurrent`). New public items: `Limits::validate`, `EngineConfig::validate`/`per_tenant_cap`,
`LimitsError`, the `*_RANGE` constants, `WORKER_STACK_BYTES`, `hook_order`, `sanitize_detail`,
`MAX_DETAIL_BYTES`, `imports::{HOST_CALL_FUEL, HOST_BYTE_FUEL}`. Budgets are unchanged: 50 ms per
guard, 100 ms per hook, max 8 guards; a guard's (hook's) budget starts once the envelope is
validated, and validation gets a budget of the same length. `RunStats::kernel_bytes` now reports the
charged bytes.

Benchmark (`mise run bench:sandbox`, `BENCH_SECONDS=20`, same machine as the gate report; other
agents were running, so the gate revision was re-measured back to back for comparison. Load average:
~19 → 10 for the gate run, ~9 → 3 for H1b):

| Scenario (ms)                 | Gate report §3 p50/p95/p99 | Gate re-run p50/p95/p99    | H1b p50/p95/p99            |
| ----------------------------- | -------------------------- | -------------------------- | -------------------------- |
| 1 guard, paced 50 rps         | 0.65 / 0.96 / 1.25         | 0.79 / 1.22 / 1.55         | 0.79 / 1.13 / 1.30         |
| 3 guards (hook), paced 50 rps | 1.83 / 2.52 / 3.04         | 1.99 / 2.63 / 3.03         | 2.15 / 2.65 / 2.92         |
| 1 guard, unpaced, fuel on     | —                          | 0.63 / 0.91 / 1.17         | 0.71 / 0.88 / 1.15         |
| 16 threads, unpaced (evals/s) | 3.24 / 5.58 / 6.90 (4,772) | 3.20 / 5.40 / 6.60 (4,843) | 3.50 / 4.53 / 4.99 (4,502) |

The two thread hand-offs (validation, guest) cost ~0.05–0.1 ms at p50, against p95 < 25 ms and
p99 < 75 ms targets. The 16-thread scenario sends every request as one tenant, which may now use
only 8 of the 16 workers, hence ~7% lower throughput and a tighter tail. Fuel per reference
evaluation rose from 612k to 694k (host calls metered); its kernel charge reads 160 bytes (was 109
data bytes).
