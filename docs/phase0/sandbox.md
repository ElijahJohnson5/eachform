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

| Tool               | Version                                                           | Pinned in                                                                                                                                        |
| ------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| extism-js (JS PDK) | 1.7.0 release (binary reports `1.6.1`)                            | `mise.toml` `github:extism/js-pdk`, archive sha256 per platform in `mise.lock`, **binary sha256** in `packages/guest-sdk/src/build/toolchain.ts` |
| Binaryen           | version_133 (`wasm-merge`, `wasm-opt`)                            | `mise.toml` `github:WebAssembly/binaryen`, `mise.lock`, **binary sha256** (plus `lib/libbinaryen.dylib` on macOS) in `toolchain.ts`              |
| wasm-tools         | 1.263.0 (inspection only, not used by the build)                  | `mise.toml` `aqua:bytecodealliance/wasm-tools`, `mise.lock` (+ GitHub attestation)                                                               |
| esbuild            | 0.28.2 (postinstall denied)                                       | pnpm catalog, `pnpm-lock.yaml` integrity                                                                                                         |
| Wasmtime           | =51.0.0, features `cranelift, parallel-compilation, runtime, std` | root `Cargo.toml`                                                                                                                                |
| Extism Rust SDK    | =1.41.0 (comparison only, optional feature)                       | root `Cargo.toml`                                                                                                                                |
| Rust / Node        | 1.100.1 / 26.14.0                                                 | `rust-toolchain.toml` / `mise.toml`                                                                                                              |

Commands:

```sh
mise install                    # installs extism-js, binaryen, wasm-tools (checksums from mise.lock)
mise run guests:build           # TS guards -> target/guests/*.wasm (rust:test depends on it)
mise run check                  # includes the sandbox matrix
mise run ts:test -- packages/guest-sdk/src/build/   # build tests (need the toolchain dirs mise sets)
mise run bench:sandbox          # benchmark (BENCH_SECONDS=20 by default)
mise run sandbox:extism-comparison   # Extism host evaluation (optional feature)
```

### Build pipeline (`packages/guest-sdk/src/build/`)

Hardened in work package H2 (review findings 2, 5 and 12). `buildGuard` runs three subprocesses,
each through `runIsolated` (`isolated.ts`):

1. **Bundle worker** (`bundle-worker.ts`, `node` = `process.execPath`): esbuild bundles the guard plus
   the guest glue into one ES2020 CommonJS file (what QuickJS-ng accepts). Imports are confined to
   the feature source root (below).
2. **`extism-js --skip-opt`**: QuickJS + Wizer pre-initialization (top-level guard code runs here),
   then `wasm-merge`, which extism-js runs by name.
3. **`wasm-opt --enable-reference-types --enable-bulk-memory --strip -O3`**: the flags extism-js
   1.7.0 itself uses (`crates/cli/src/opt.rs`), pinned in `build-guard.ts`. The build runs it
   itself because extism-js ignores wasm-opt's exit status, so a killed or failed optimizer would
   have gone unnoticed.

The output is a Wizer-initialised module of ~2.49 MB with 38 initial pages (2.38 MiB) of linear
memory. `buildGuard` returns the artifact digest and the digest of the bundled JavaScript (the
compiler input). A build takes ~1–1.5 s per guard.

**Imports (finding 2).** A guard may import only `@adaptive/guest` (mapped to an allow-list of the
SDK's guest-side files: `guest`, `guard`, `result`, `guest-entry`) and relative `.ts`/`.js` files,
named with their extension, that resolve **after `realpath`** inside the feature source root
(`--root`, default the guard's directory; `guests:build` passes the example's `hooks/`). Rejected
with a build error naming the import: absolute paths, `..` escapes, symlinks leaving the root, URL
or built-in specifiers (`node:`, `data:`, `file:`), bare packages (including other workspace
packages), any other extension (JSON, text, binary), import attributes (`with { type: ... }`),
`require()`, dynamic `import()` (literal or not), sources over 1 MiB. esbuild itself never reads
the filesystem: every module lives in a plugin namespace and is read by the plugin after the checks
with an explicit `ts`/`js` loader, and there are no `tsconfig.json`/`package.json` lookups.

**Subprocess isolation (findings 2, 5).** Each subprocess gets:

| Control           | Bundle worker                                   | extism-js (and its Wizer child, wasm-merge) / wasm-opt                        |
| ----------------- | ----------------------------------------------- | ----------------------------------------------------------------------------- |
| Environment       | empty (esbuild's service inherits it)           | extism-js: `PATH=<pinned binaryen>/bin`, `TMPDIR=<work>/tmp`; wasm-opt: empty |
| Working directory | fresh `mkdtemp` dir (0700), removed afterwards  | same                                                                          |
| Wall clock        | 60 s, then `SIGKILL` to the whole process group | 120 s per step, same                                                          |
| `RLIMIT_CPU`      | 60 s                                            | 120 s                                                                         |
| `RLIMIT_DATA`     | 2 GiB (Node needs > 512 MiB just to start)      | 1 GiB (a normal build peaks at ~120 MB)                                       |
| `RLIMIT_FSIZE`    | 64 MiB                                          | 64 MiB                                                                        |
| Core dumps        | off                                             | off                                                                           |

Limits are set with `ulimit` by `/bin/sh` (absolute path) before `exec`, soft = hard, so
descendants inherit them and cannot raise them. Verified on Linux (WSL2); macOS largely ignores
`RLIMIT_DATA` (untested here). Effect: the top-level memory bomb from finding 5 (~3 GB, 18 s before)
now fails the build in ~1.4 s at < 800 MB; a top-level busy loop is stopped by the CPU limit or the
wall clock (tests in `review-build.test.ts`). With an empty environment, `.env` values, CI secrets,
`NODE_OPTIONS` and `ESBUILD_BINARY_PATH` no longer reach the bundler or the compilers (canary tests in
`isolated.test.ts` and `build-guard.test.ts`).

**Not isolated here: network and filesystem.** The build machine's network and readable files are
still reachable by the tool processes themselves. Guard code cannot use them at build time: imports
are confined as above; Wizer runs with WASI but no preopened directories or sockets; the Extism
HTTP host function traps during pre-initialization (test: a top-level `Http.request` fails the
build). The Phase 3 build plane must still run this in an isolated, disposable worker with no
network and no credentials (spec §3, §11); `runIsolated` is the local stand-in, not that worker.

**Clock and randomness (finding 5).** A generated prelude, evaluated before any guard module,
replaces `Date.now`, argument-less `Date`/`new Date()`, `Math.random`, `performance.now` and
`crypto.getRandomValues`/`randomUUID` with stubs that throw "not available to guards". Top-level
code that reads them fails the build instead of baking a build-time value (a time bomb or build-time
switch) into the snapshot. Defense in depth: it does not change the engine's own seeds (below), and
`--raw` test guests do not get it (they exercise the host's WASI denials).

### Toolchain pinning (finding 12)

- **No `PATH` lookups.** The build gets the install directories from `ADAPTIVE_GUEST_EXTISM_JS_DIR`
  and `ADAPTIVE_GUEST_BINARYEN_DIR`, which the `guests:build` and `ts:test` tasks set from
  `mise where <tool>` (absolute paths required). extism-js gets only Binaryen's `bin` directory as
  its `PATH` and re-invokes itself through its absolute `argv[0]`; wasm-opt runs by absolute path.
- **Hash check before use.** `resolveGuestToolchain` checks the sha256 of `extism-js`,
  `bin/wasm-merge`, `bin/wasm-opt` (and `lib/libbinaryen.dylib` on macOS) against
  `toolchain.ts`, refuses symlinks out of the install directory and platforms without pinned
  hashes, and re-hashes a file when its size, times or inode change. A file swapped between the
  check and `exec` (same user) is not detected; the build worker's read-only toolchain (spec §11)
  closes that.
- **`node_modules/.bin` is no longer on `PATH`.** `mise.toml` dropped `_.path`; it put
  `node_modules/.bin` before every mise tool, so an npm dependency shipping a `node`, `pnpm`,
  `extism-js` or `wasm-opt` bin (the `binaryen` npm package ships `wasm-opt`) would have shadowed
  them. npm tools now run through `pnpm exec` (tasks, `lefthook.yml`).
- **Hash provenance.** extism/js-pdk and Binaryen publish a `.sha256` file next to every release
  archive. On 2026-12-02 each archive for linux-x64, linux-arm64, macOS x64 and arm64 was
  downloaded, checked against that file (which also equals the digest GitHub reports for the asset
  and the checksum in `mise.lock`), and extracted; `toolchain.ts` holds sha256 of the extracted
  binaries, and the binaries mise installed here match. `mise.lock` still records these two tools
  with `checksum_source = "mise-versions"` (mise's index, not an attestation), but its values are
  the upstream ones. Neither release has signature files among its assets, and the GitHub
  attestations API returns none for these archives (it returns two for the pinned wasm-tools
  archive, which `mise.lock` records as `provenance = "github-attestations"`).

  | Archive (upstream `.sha256`)                | sha256                                                             |
  | ------------------------------------------- | ------------------------------------------------------------------ |
  | `extism-js-x86_64-linux-v1.7.0.gz`          | `63b72da2f5e88655522dc21477de549f238a2f40546a69ce4e0fce7e78654035` |
  | `extism-js-aarch64-linux-v1.7.0.gz`         | `025f4050b199d68413c159bde1187271ae270021a9f7171e7beb509922821f2a` |
  | `extism-js-x86_64-macos-v1.7.0.gz`          | `cce4a756eceb34b5aaac5ea864607d6c8b0610535e2c1b0c05a96bdbda69c7bb` |
  | `extism-js-aarch64-macos-v1.7.0.gz`         | `12c01c2bb2240a6a05a4f8babe680c793c397d84e6a1497a7ca1312e78a475c3` |
  | `binaryen-version_133-x86_64-linux.tar.gz`  | `2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489` |
  | `binaryen-version_133-aarch64-linux.tar.gz` | `89c07ea56faf38d0fbecf36ca8ec0721756716185f265b568e133d427f299bf8` |
  | `binaryen-version_133-x86_64-macos.tar.gz`  | `13a9b90be775c6389ce3d1f879cb8627bea56708ba8c122983941d53a8199b95` |
  | `binaryen-version_133-arm64-macos.tar.gz`   | `ad66da82ac13f163e424b1643f16c6dfcccc98b5966296b43e52d3cab04f84a8` |

  To re-derive a binary hash: `gunzip -c extism-js-<platform>-v1.7.0.gz | sha256sum`, or
  `tar -xzf binaryen-version_133-<platform>.tar.gz` and `sha256sum binaryen-version_133/bin/wasm-opt`.
  Updating a tool means updating `mise.toml`, `mise.lock` and `toolchain.ts` together.

### Reproducibility (finding 5)

**Not bit-for-bit reproducible; bounded and explained.** Ten builds of the same trivial guard
(`defineGuard(() => ({ allowed: true }))`) on 2026-12-02 gave ten different digests. Compared with
`wasm-tools objdump` and a section/memory-image diff (`review-build.test.ts` has the parser):

- **Every section except `data` is byte-identical**: types, imports, functions, table, memory,
  globals, exports, elements, data count, code (1,132,489 bytes) and the `producers` and
  `target_features` custom sections. No timestamps, paths or build IDs are embedded.
- **The `data` section is Wizer's linear-memory snapshot.** Rebuilt as a memory image
  (2,490,317 bytes), two builds differ in **125–184 bytes** in ~25–30 short runs: 8-byte values that
  look like PRNG state (QuickJS `Math.random`), 16-byte runs (hash seeds, e.g. Rust `RandomState`
  keys), one 8-byte value in the epoch-nanoseconds range (a timestamp), permuted hash-table entries
  and an 11-character random identifier string.
- **Why the review saw ~1.1 MB of differences:** in 3 of 8 builds the encoded data section is
  3–6 bytes longer (Wizer's segment merging and wasm-opt's memory packing depend on zero runs in
  the snapshot), so a raw byte comparison shows every later byte as different (~300 KB here,
  ~1.1 MB without wasm-opt). The memory image itself never changes size.
- **Cause:** extism-js 1.7.0 embeds Wizer 4.0.0 configured with `allow_wasi(true)` and real WASI
  clocks and `random_get` (`crates/cli/src/opt.rs`); the engine seeds itself during
  pre-initialization. The CLI has no option to fix the clock or entropy, and it wizens its embedded
  engine in a child process, so the build cannot substitute its own Wizer host.

Fixed in H2: the **compiler input is reproducible** (identical bundle digest from two checkout
locations; module ids are root-relative, where the old bundle embedded `cwd`-relative paths in
comments, and nothing depends on `tsconfig.json` or `node_modules`); the wasm-opt flags are pinned in
our code; guard code can no longer read the clock or entropy at build time (prelude above). Tests:
`review-build.test.ts` checks that two builds have identical non-data sections and differ in at
most 512 memory bytes, and that bundles match across checkouts. The original PoC (identical artifact
digests) stays skipped.

Remaining: ~100–200 bytes of engine state per build, so a digest identifies a build, not a source;
approval must bind to the artifact digest (as before) and a rebuild can only be compared modulo the
snapshot. Fix options for Phase 3: run pre-initialization in the Rust build worker with Wasmtime's
own Wizer support and a WASI context with fixed clocks and a seeded RNG (needs the un-wizened
engine module, which js-pdk releases do not ship), or get an upstream extism-js option.

Other findings about the toolchain:

- `Math.random` in `--raw` guests is callable at runtime but replays the PRNG state snapshotted at
  build time (verified: same value on every fresh instance). It is deterministic, not an entropy
  source. Guards built normally get the throwing stub.
- An unrelated `.pnp.cjs` (Yarn Plug'n'Play) in a parent directory of this machine broke esbuild's
  default resolution; the bundler now resolves every import itself.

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
- **`Math.random`** is deterministic per artifact in `--raw` guests; since H2, guards built through
  `defineGuard` get a throwing stub instead (§1).
- **Non-reproducible builds** (differences confined to ~100–200 bytes of the Wizer snapshot) and
  build-time execution of top-level code, now under an empty environment and resource limits but
  not yet in an isolated build worker (see §1).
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

## 10. Compilation budget (H1a)

Fixes review findings F1 and F8 (`docs/phase0/sandbox-review.md`): compiling an untrusted module
was unbounded (a 457 KB module took 103 s and 13 GB), used every core, ran outside admission, was
not single-flighted, and the module cache never evicted. Code: `crates/runtime/src/sandbox/`
`precheck.rs`, `compile.rs`, `cache.rs`, `engine.rs` (`SandboxEngine::load`); tests:
`crates/runtime/tests/compile_budget.rs` and the re-enabled `review_f1_*`.

**Why a probe and not an out-of-process compiler.** The workspace forbids `unsafe`, so a module
compiled elsewhere cannot be loaded back (`Module::deserialize` is `unsafe`, and Wasmtime's on-disk
cache would load native code written by a process that just handled hostile input). Compilation
cannot be interrupted in-process either. So the runtime first compiles the module in a disposable,
resource-limited child (the _budget probe_), and compiles it in-process only if the probe finished
within budget: same Wasmtime build, same code-generation settings (`engine::wasm_config`), so the
probe proves the in-process compile is cheap. The price is compiling every new module twice.

`load` pipeline for a module not in the cache (any failure is a `VerifyError`; callers map every
`VerifyError` to `not_verified`, as before):

1. Size ≤ 32 MiB (`TooLarge`).
2. **Shape pre-check** (`precheck::check_shape`): one linear `wasmparser` pass (pinned to the
   version Wasmtime 51 uses). Rejects malformed bytes and components (`Compile`), imports outside
   the allow-list (`ForbiddenImport`), and any `ShapeLimits` value exceeded (`Shape`). No process
   is spawned.
3. Take one of `CompileBudget::max_concurrent` **compile slots** (separate from evaluation
   admission; held for the rest of the compile).
4. `Module::validate` (linear; invalid modules never reach the probe; `Compile`).
5. **Budget probe**: `adaptive-runtime __compile-probe` with the module on stdin. Exceeding the
   budget is `CompileBudget(WallTime | CpuTime | Memory)`; a missing, stale or misbehaving probe
   binary is `Probe` (fail closed).
6. In-process `Module::from_binary` (Wasmtime's parallel compilation), then the existing import,
   export and link checks.
7. Insert into the bounded cache.

Concurrent `load`s of one digest are **single-flight**: the first caller runs steps 1–7, the others
wait for its result (errors included). Failures are not cached.

Probe child confinement:

| Control                  | How                                                                                      | Platform |
| ------------------------ | ---------------------------------------------------------------------------------------- | -------- |
| Wall clock               | Parent polls `try_wait` (1–10 ms) and `SIGKILL`s at `wall_time`                          | all      |
| CPU                      | `RLIMIT_CPU` soft = `cpu_time` (rounded up to seconds), hard = +1 s; single-threaded     | Unix     |
| Memory                   | `RLIMIT_AS` = `memory_bytes`; allocation failure aborts the child                        | Linux    |
| No core files / file I/O | `RLIMIT_CORE` = 0, `RLIMIT_FSIZE` = 0                                                    | Unix     |
| No new processes/threads | `RLIMIT_NPROC` = 0 (ignored for root)                                                    | Linux    |
| Privileges               | `PR_SET_NO_NEW_PRIVS`, not dumpable, `PR_SET_PDEATHSIG` = `SIGKILL`                      | Linux    |
| Environment / fds        | `env_clear()`, cwd `/`, stdin/stdout piped, stderr null; std opens fds `O_CLOEXEC`       | all      |
| Protocol                 | Child checks a protocol/version argument; answers `ok` or exits 3 with the compile error | all      |

The child applies its limits to itself (via `rustix`'s safe `setrlimit`/`prctl`) before it reads a
byte of the module; hard limits cannot be raised back. `std`'s `pre_exec` would need `unsafe`.

**Platforms.** The runtime targets Linux, where every control above applies. macOS accepts
`RLIMIT_AS` but does not enforce it, so only the wall clock, CPU and the remaining rlimits apply
there. Windows has no rlimits or `prctl`: only the wall-clock kill applies (a Job Object would be
the equivalent; not implemented).

Defaults (`EngineConfig::{compile, shape, cache}`; tests tighten them):

| Setting                             | Default                         | Measured on the QuickJS guests (`target/guests/*.wasm`, 2.49 MB) |
| ----------------------------------- | ------------------------------- | ---------------------------------------------------------------- |
| `CompileBudget::wall_time`          | 30 s                            | probe 1.4 s (release), 1.9–2.1 s (dev profile)                   |
| `CompileBudget::cpu_time`           | 10 s                            | 1.4 s user (release), 1.9 s (dev)                                |
| `CompileBudget::memory_bytes`       | 512 MiB (address space)         | 68–70 MiB peak RSS; compiles with `RLIMIT_AS` = 100 MB (release) |
| `CompileBudget::max_concurrent`     | 2                               | —                                                                |
| `CompileBudget::probe_program`      | see below                       | —                                                                |
| `ShapeLimits::max_functions`        | 10,000                          | 1,617                                                            |
| `max_function_body_bytes`           | 512 KiB                         | 51,206                                                           |
| `max_locals_per_function`           | 1,000                           | 82                                                               |
| `max_control_depth`                 | 1,024                           | 294                                                              |
| `max_code_bytes`                    | 8 MiB                           | 1,132,487                                                        |
| `max_data_bytes`                    | 16 MiB                          | 1,268,979                                                        |
| `max_data_segments`                 | 100,000                         | 10,000                                                           |
| `max_element_items`                 | 65,536                          | 942                                                              |
| `max_types` / `globals` / `exports` | 4,096 / 4,096 / 1,024           | 118 / 1 / 15                                                     |
| `CacheLimits::max_modules`          | 256                             | —                                                                |
| `CacheLimits::max_bytes`            | 2 GiB (compiled image + module) | 8.8 MB per QuickJS guest                                         |

CPU time is the primary time bound; the wall clock is a backstop for a stalled child, and it grows
with machine load: with a 10 s wall default, the reference guard's probe was killed in the test
suite while other agents drove the load average to 67.

The guard's source only changes the data segments (the code section is the QuickJS engine), so
the code-shape limits hold for any `extism-js` 1.7.0 guard. Measured with `module_shape` in
`compile_budget.rs`.

**Probe binary.** `CompileBudget::probe_program`, or by default the current executable when it is
`adaptive-runtime` (production), else the nearest `adaptive-runtime` in the five directories above
the current executable (Cargo's `target/<profile>/` layout: tests, benches and `cargo run
--example`). Other embedders must set it. `mise run demo:phase0` uses `cargo run --example`, which
does not build the binary; it finds the one `rust:test` built. On a fresh clone run
`cargo build -p adaptive-runtime` first (or add it to the task; see open questions in the H1a
report).

**Cache.** LRU by `max_modules` and approximate bytes (`Module::image_range` + module length).
Eviction drops only the cache's `Arc`: a `GuardModule` in use stays valid; loading it again
recompiles under the budget. `SandboxEngine::cache_stats()` reports hits, misses, evictions and
the current size.

Measurements (same machine as §5, WSL2, other agents active):

| What                                                                     | Before H1a    | Now                                                              |
| ------------------------------------------------------------------------ | ------------- | ---------------------------------------------------------------- |
| Cold load of the 2.49 MB reference guard, release (`bench:sandbox`)      | p50 208 ms    | p50 1.61 s, max 2.28 s (n = 5): probe ~1.4 s + compile ~0.2 s    |
| Probe alone, reference guard (`/usr/bin/time`, release / dev)            | —             | 1.43 s / 1.9–2.1 s wall, 68–70 MiB peak RSS                      |
| `load_uncached`, reference guard, dev profile (`compile_budget.rs`)      | ~0.9 s        | 2.3–4.3 s (serial run, other agents active)                      |
| `review_f1` PoC (110 KB regalloc bomb, n = 5000)                         | 5.7 s, 0.8 GB | rejected by the pre-check in 1.4 ms (`LocalsPerFunction`)        |
| Same bomb, pre-check off, 300 ms wall budget                             | —             | `WallTime` in 364 ms                                             |
| Same bomb, pre-check off, 1 s CPU budget                                 | —             | `CpuTime` in 1.08 s                                              |
| Same bomb, pre-check off, 256 MiB memory budget                          | —             | `Memory` in 0.63 s                                               |
| Same bomb (89 KB variant), release probe, default 512 MiB                | —             | rejected (needs 612 MiB RSS, 0.84 s CPU unconstrained)           |
| Largest bomb the default shape admits (n = 1000, 17.5 KB), release probe | —             | compiles in 0.05 s CPU, 40 MiB RSS                               |
| Warm evaluation latency (`bench:sandbox`)                                | p50 0.70 ms   | p50 0.67 ms (unchanged: the execution path is untouched)         |
| `mise run check` Rust tests (nextest, whole workspace)                   | 10.2 s (81)   | 25.8 s (102 tests; each test process probes the guests it loads) |

Residual risks:

- The in-process compile is still not interruptible; it is bounded only because the probe proved
  the same compile cheap. A nondeterministic Cranelift cost difference between probe and parent
  (none known) would weaken that. It runs with Wasmtime's parallel compilation, so it can use all
  cores for the short time the probe proved (about 0.2 s for a QuickJS guest in release).
- Every new module is compiled twice (probe single-threaded, then in-process).
- Failures are not cached: re-loading a module that exceeded the budget costs up to `wall_time` of
  one compile slot each time. Rate-limit or remember rejected digests at the caller (activation).
- A `SIGABRT` is reported as `Memory` (it is also Rust's native-stack-overflow abort); an unexpected
  `SIGKILL` (e.g. the kernel OOM killer) as `CpuTime`. Both reject the module.
- No seccomp filter in the probe; a Cranelift exploit in the child is contained only by the rlimits,
  `no_new_privs` and the child holding no secrets (empty environment, no extra fds). The build
  plane (C33) should still be the first line.

## 11. Execution hardening (H1b)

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
