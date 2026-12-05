# ADR-0004: Guard ABI and sandbox engine

- **Status:** tentative (verified by the Phase 0 spike on one machine; pending the independent
  WP-B-R security review and a native-Linux benchmark)
- **Date:** 2026-12-02
- **Spec refs:** §5.2, §5.3, §11, §15 (Runtime), §17.3

## Context

V0 hooks are pure guards: envelope JSON in, `{allowed, reasonCode?, message?}` out (§5.2). Feature
code is untrusted, written in TypeScript, and must run with no filesystem, network, clock or
randomness, under enforced CPU, memory, input and output limits, with no state shared between
evaluations or tenants (§5.3, §11). The spec asked us to evaluate Extism first and fall back to
direct Wasmtime or a declarative interpreter if Extism cannot enforce the limits.

The spike (`docs/phase0/sandbox.md`) found that the Extism JS PDK toolchain (`extism-js`, QuickJS-ng
plus Wizer) produces good guest modules, but the Extism **host** SDK cannot enforce two
requirements for them:

1. `extism-js` modules import WASI, and Extism builds the WASI context itself with the real clock
   and real entropy. Its host-function callbacks cannot write guest linear memory, so the WASI
   functions cannot be replaced from outside.
2. Extism implements timeouts and cancellation by incrementing the engine epoch with a 1-tick
   deadline, so one tenant's timeout or cancel interrupts every in-flight call of the same module.

Both were reproduced by `crates/runtime/tests/extism_comparison.rs` (removed on 2026-12-04; see
the addendum below).

## Decision

**Guest toolchain.** Guards are TypeScript written against `@adaptive/guest`
(`defineGuard`), bundled by esbuild (ES2020 CommonJS, imports restricted to the SDK and relative
files) and compiled by the pinned `extism-js` 1.7.0 + Binaryen 133. The module exports
`evaluate() -> i32` and `memory`.

**Engine.** The runtime embeds **Wasmtime 51 directly** and implements the guest's imports itself:

- `extism:host/env` (the Extism kernel ABI): input, output and memory functions over a bounded,
  per-evaluation host buffer. `http_*` and `var_set` trap; `config_get`/`var_get` return nothing;
  logs are dropped.
- `wasi_snapshot_preview1`: only the 12 functions QuickJS links. `clock_time_get` and `random_get`
  trap, the environment is empty, there are no preopened directories or stdin, stdout/stderr are
  discarded, `proc_exit` traps.
- Anything else imported (any other WASI call, sockets, user host functions, imported memory)
  fails verification; the module never runs.

**ABI.** Input: the envelope, validated by the `adaptive-protocol` pipeline as a `guard-envelope`
and re-serialized by the host in RFC 8785 canonical form (≤ 64 KiB), read through
`input_length`/`input_load_*`. Output: one `output_set` of ≤ 16 KiB of UTF-8 JSON that must decode
as a protocol `guard-result`. Success: `evaluate` returns 0, no `error_set`. Anything else is a
typed `unavailable` outcome (protocol `UnavailableKind`, including `invalid_input` and
`cancelled`); nothing maps to `allowed`.

**Limits.** Size checks before execution (input) and at `output_set` (output); Wasmtime fuel as
the deterministic CPU budget (default 500M ≈ 20 ms on the Phase 0 machine); epoch interruption
with per-store deadlines and a cancel flag as the wall-clock backstop (default 50 ms per guard,
100 ms per hook); a `ResourceLimiter` that traps on memory growth past the limit (default 32 MiB);
one memory, table and instance per store; an admission limit on concurrent executions; a fresh
`Store` and instance per evaluation from a precompiled, digest-cached module.

## Alternatives considered

- **Extism host SDK.** Rejected for now for the two reasons above. It also has no output-size cap
  and pulls a second Wasmtime major plus `wasmtime-wasi`. It was kept behind an optional
  `extism-comparison` feature to re-run the evaluation on Extism upgrades, until 2026-12-04 (see
  the addendum below).
- **Javy directly** (WASI stdin/stdout ABI). Same QuickJS engine; would remove the Extism kernel
  shim but add a second guest compiler to pin. Not needed while `extism-js` output works on our
  host. Worth revisiting if the Extism JS PDK stalls.
- **Constrained declarative guard interpreter.** Not needed: the WASM path met every limit. It
  stays the fallback if a later review breaks the isolation.
- **Overriding `Date`/`Math.random` inside the guest.** Defence in depth at best; the boundary must
  be the host.

## Consequences

- We own a small, auditable host surface (37 import functions: 25 kernel, 12 WASI) instead of Extism's WASI context.
  Upgrading `extism-js` can add imports; verification rejects such modules until the allowlist is
  reviewed.
- Guards cannot observe time or entropy. `Math.random` still works but replays a PRNG state
  snapshotted at build time, so it is deterministic per artifact.
- `extism-js` output is not reproducible (Wizer snapshot state differs per build), so an artifact
  digest identifies a build, not a source. Top-level guard code runs at build time inside Wizer
  with real WASI; the build plane must sandbox the compiler.
- Wall-clock deadlines alone are load-dependent; fuel plus admission keeps outcomes deterministic
  under normal load, and the wall clock remains a hard backstop.
- All tenants share one runtime process. A Wasmtime bug that escapes the sandbox is not contained
  by this design; production needs the independent review and process-level hardening (§11).

## Verification

- `crates/runtime/tests/sandbox_matrix.rs` and `reference_guard_fixtures.rs` (51 runtime tests
  with unit tests, all pass under `mise run check`). The fixture test runs the compiled reference
  guard against `protocol/fixtures/guards/installation-compliance.json`.
- `crates/runtime/tests/extism_comparison.rs` (`mise run sandbox:extism-comparison`, 8/8 reproduced
  the Extism gaps; removed on 2026-12-04, recoverable from git history).
- `crates/runtime/benches/guard_eval.rs` (`mise run bench:sandbox`): warm p95/p99 well under the
  25/75 ms targets on WSL2; see `docs/phase0/sandbox.md`.
- Pending: WP-B-R independent security review; native-Linux benchmark; re-run on every Wasmtime
  or `extism-js` upgrade (§5.3 "recheck semantics after runtime upgrades").

## Addendum (2026-12-04): Wasmtime 51.0.1, Extism comparison removed

RustSec published 15 Wasmtime advisories on 2026-12-04 (RUSTSEC-2026-0633 to 0648, except 0644),
covering memory corruption, Spectre guards, fuel accounting and host panics. The runtime moves to
the patch release `wasmtime =51.0.1`, which fixes all of them. Extism 1.41.0 (the latest) needs
Wasmtime `^49`, for which no patched release exists, so the optional `extism-comparison` feature,
its test and the `sandbox:extism-comparison` task are removed (owner decision) rather than
exempted: an advisory exception is per ID and would also hide the advisories for the runtime's
own Wasmtime. The evaluation's findings above stand; re-run it from git history if Extism moves to
a patched Wasmtime.
