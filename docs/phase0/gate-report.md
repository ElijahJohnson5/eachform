# Phase 0 gate report

**Date:** 2026-12-02 · **Commit:** `main` at the `phase0-gate` tag · **Spec:** §14 Phase 0, §17

**Outcome (2026-12-02): passed with conditions.** The decisions are in §7. Both exit criteria are met: the
framework smoke tests pass, and the sandbox compiles TypeScript and enforces its limits and
isolation. The independent security review found two **high** findings outside the sandbox's
isolation core: unbounded compilation of untrusted modules, and build-time file and environment
exfiltration. Fix them, plus the two medium ones, before any feature code that we did not write
ourselves runs anywhere other than a developer machine. Phase 1 uses handwritten features, so the
hardening can run as the first Phase 1 work package without blocking the reference app. The security
findings are being fixed now, before Phase 1.

## 1. Exit criteria (§14 Phase 0)

| Criterion                                                                        | Result | Evidence                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Laravel Rust scaffold, auth, DB, queue, Inertia smoke tests pass                 | Pass   | `mise run management:test`: 24/24 against Postgres + S3, also in CI (`management` job). [laravel-rust.md](laravel-rust.md), ADR-0002                                                                                                        |
| Sandbox compiles TS and enforces limits and isolation (or a documented fallback) | Pass   | 44-case hostile matrix + 13 shared-fixture cases in `mise run check`; `mise run demo:phase0`. [sandbox.md](sandbox.md), ADR-0004. No fallback needed: Wasmtime used directly, after Extism's host SDK was evaluated and rejected with tests |
| Threat model                                                                     | Done   | [threat-model.md](../threat-model.md), with a traceability table to fill in phase by phase                                                                                                                                                  |
| ADRs for deployment, UI and ABI                                                  | Done   | 0001–0009 (all tentative), see [ADR index](../adr/README.md)                                                                                                                                                                                |
| Versions pinned                                                                  | Done   | §4                                                                                                                                                                                                                                          |

### §17 first-task checklist

1. Laravel Rust + Inertia React scaffold, agent skills checked in, Postgres + object store, smoke
   tests with commands and results: **done** (WP-A).
2. Cargo protocol/runtime crates and pnpm packages, plus the ADRs: **done** (Wave 0, WP-D).
3. TS guest → WASM → Rust host with allow, deny, timeout, memory, forbidden capabilities,
   determinism, and a benchmark on named hardware: **done** (WP-B, WP-B2, independent review WP-B-R).
4. Canonical contract schema plus a guard fixture shared between Rust and TS, and the quickstart:
   **done** (WP-C, WP-D).
5. Runnable demo, tests, known issues, dependency versions, decision log: **this report**,
   `mise run demo:phase0`.

## 2. How to reproduce

```sh
mise install && mise run bootstrap
mise run check            # TS 328 pass / 4 skipped, Rust 81 pass / 10 skipped (the skips are review PoCs)
mise run infra:up && mise run management:test   # 24/24
mise run demo:phase0      # compiled compliance guard: fixtures, tenants, deny-wins, hostile guests
mise run bench:sandbox    # §3
```

## 3. Measured results

Hardware: AMD Ryzen 7 9800X3D (8C/16T), 31 GiB RAM, WSL2 kernel 6.18.58.1. The runtime is a
debug build, with Cranelift/Wasmtime at opt-level 2. Load average was 30 at the start of the run
and 5 at the end. **These are WSL2 numbers.** A native Linux run is still owed for the record.

| Scenario (reference guard, fresh instance per call)          | p50 ms | p95 ms | p99 ms | Target (§5.3)      |
| ------------------------------------------------------------ | ------ | ------ | ------ | ------------------ |
| 1 guard, paced 50 rps, 20 s                                  | 0.65   | 0.96   | 1.25   | p95 < 25, p99 < 75 |
| 3 guards on one hook, paced 50 rps                           | 1.83   | 2.52   | 3.04   | same               |
| 16 threads unpaced (4,772 evals/s)                           | 3.24   | 5.58   | 6.90   | —                  |
| Cold: verify + compile 2.4 MB module (then cached by digest) | 188    | 212    | 212    | —                  |

- **Per evaluation:** 2.38 MiB guest memory (32 MiB limit), at most 612k fuel (500M budget,
  roughly 20 ms).
- **Benchmark process:** peak RSS 312 MiB.
- **Not measured:** host↔runtime IPC within the 100 ms total budget. It needs the Phase 1 private
  runtime API.

## 4. Pinned versions

| Area                | Versions                                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Toolchains          | Rust 1.100.1, Node 26.14.0, pnpm 12.25.1, mise ≥ 2026.12.1                                                                           |
| Management          | laravel-rust =0.1.4, inertia-laravel-rust 0.1.1, Laravel CLI 0.4.0, sqlx 0.9.1, axum 0.8.9, tokio 1.54.1, aws-sdk-s3 1.163.0         |
| Management frontend | React 19.3.0, @inertiajs/react 3.8.0, Vite 8.3.8, Tailwind 4.3.3, shadcn CLI 4.23.1                                                  |
| Sandbox             | wasmtime =51.0.0; guest toolchain extism-js 1.7.0, Binaryen 133, wasm-tools 1.263.0 (checksums in `mise.lock`); esbuild 0.28.2       |
| Protocol            | jsonschema =0.63.2, serde_json_canonicalizer =0.4.1, sha2 =0.11.3; ajv 8.20.0, @noble/hashes 2.4.0, json-schema-to-typescript 16.0.0 |
| Tooling             | TypeScript 7.0.2, vitest 5.1.2, oxlint 1.96.0, oxfmt 0.81.0, cargo-nextest 0.9.152, cargo-deny 0.22.2, lefthook 2.2.4                |
| Services            | postgres:18.7-alpine, chrislusf/seaweedfs:4.56                                                                                       |

## 5. Decision log

| Decision                                                                                                     | Where                              | Status                          |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------- | ------------------------------- |
| Shared core + per-tenant installations, not forks                                                            | ADR-0001                           | tentative                       |
| Management on Laravel Rust; every listed capability verified; migrations are forward-only                    | ADR-0002                           | tentative                       |
| Local data plane: runtime sidecar, signed snapshots                                                          | ADR-0003                           | tentative                       |
| Guard ABI: Extism kernel ABI + deny-by-default WASI shim on **Wasmtime directly** (Extism host SDK rejected) | ADR-0004                           | tentative                       |
| Protocol v1: JSON Schema 2020-12, RFC 8785 canonical JSON, `sha256:` digests                                 | ADR-0005                           | tentative                       |
| Pure synchronous guards, deny wins, fail closed                                                              | ADR-0006                           | tentative                       |
| Declarative UI protocol                                                                                      | ADR-0007                           | tentative                       |
| Versioning, revocation, 24h lease, kill switch                                                               | ADR-0008                           | tentative                       |
| Monorepo tooling; **SeaweedFS replaces MinIO** (no published images); new `packages/protocol`                | ADR-0009                           | tentative; S3 smoke test passed |
| Management frontend on plain Vite, not Vite Plus (pnpm trust policy rejects its pinned `tsrs` prerelease)    | laravel-rust.md G1                 | decided                         |
| Management tests use a scoped `adaptive_control_test` role (CREATEDB, not superuser)                         | `infra/postgres/init-databases.sh` | done                            |
| Unavailable takes precedence over denied when aggregating guards                                             | protocol README, sandbox           | tentative                       |

## 6. Known issues

### Sandbox security review ([sandbox-review.md](sandbox-review.md))

| ID    | Severity | Issue                                                                                                                                     | Proposed fix                                                                                                                       |
| ----- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| F1    | High     | Untrusted module compilation is unbounded in the serving process (a 457 KB module took 103 s and 13 GB)                                   | Compile in a separate, killable, resource-limited process; check module shape before compiling; deduplicate loads; bound the cache |
| F2    | High     | A guard build can import any file (`/proc/self/environ`, `../`) as text into the artifact                                                 | Confine imports to the feature's source root, disable non-code loaders, give builds an empty environment on isolated workers       |
| F3    | Medium   | Deep guest recursion aborts the host on threads with a stack of 512 KiB or less                                                           | Run guests only on runtime-owned threads with a known stack size                                                                   |
| F4    | Medium   | One global admission pool lets one tenant starve the others                                                                               | Per-tenant caps plus a fair queue (threat-model C16)                                                                               |
| F15   | Medium   | Duplicate JSON keys are last-wins in envelopes and guest output, in both protocol languages                                               | Reject them in the protocol parse stage, in Rust and TS                                                                            |
| F5–F8 | Low      | Non-reproducible builds and build-time code execution, kernel allocation overhead, host calls nearly free in fuel, unbounded module cache | See review                                                                                                                         |

Each finding has a proof-of-concept test, ignored or skipped today, that asserts the property the
sandbox should have. When a finding is fixed, its test is re-enabled as a regression test.

### Other

- `GuardModule::run` is a public entry point that skips validation. Restrict it before production.
- `Math.random` replays a sequence fixed at build time: deterministic, but not denied.
- Wall-clock deadlines are sensitive to machine load, so fuel is the primary CPU budget.
- Ajv compiles validators at runtime, which breaks under a strict browser CSP. Use precompiled
  validators there.
- Laravel Rust: no generated TS types for Inertia props, `timestamp without time zone` columns,
  `is_foreign_key_violation` ignores RESTRICT, and `laravel new` runs `npm install` with install
  scripts during scaffolding.
- `jsonschema` pulls in about 80 crates; `cargo deny` warns about duplicate versions.

## 7. Decisions made at the gate review (2026-12-02)

| Question                | Decision                                                                                                                                                    | Recorded in                   |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Phase 0 gate            | Passed with conditions. Security findings are being fixed now (hardening H1a, H1b, H2, H3), before Phase 1                                                  | this report                   |
| $5,000 rule             | All three evidence items required; strictly over $5,000.00 (`valueCents > 500000`)                                                                          | ADR-0006                      |
| Required guards         | Every guard is required in v1: no valid decision means blocked. No fail-open mode (`failurePolicy: "deny"` only); an audited "advisory" mode may come later | ADR-0006                      |
| Guard budget            | Per hook: 100 ms total including host→runtime, 50 ms per guard within it, ≤ 8 guards                                                                        | ADR-0006                      |
| Actor                   | The envelope `context` is authoritative; hook input carries business data only                                                                              | ADR-0006                      |
| Hook input validation   | Both sides: server SDK before sending, runtime against the snapshot's contract (Phase 1)                                                                    | ADR-0006                      |
| Management frontend     | Stay on plain Vite; no pnpm trust-policy exception for Vite Plus                                                                                            | ADR-0002 / laravel-rust.md G1 |
| Management test DB role | Separate `adaptive_control_test` role (done); management tests run in CI (done)                                                                             | `infra/`, CI                  |

### Still open (not blocking Phase 1)

1. **Lease:** does the 24h lease run from issuance or from the last sync? Is it renewed by issuing
   a new generation (tentative) or by a separate signed lease document?
2. **Kill switch:** who may disable a required guard locally while offline, and how is that
   audited?
3. **Protocol versioning:** do we need a negotiated minor version? The real `$id` domain? The
   naming split between `protocol` and `protocolVersion`?
4. **Ownership:** may one person both author and publish a feature (§6)? Who operates and backs
   up the runtime database at customer sites?

## 8. Hardening outcome (conditions met)

The review's findings were fixed in four work packages merged on 2026-12-02 (H1a `b525e28`,
H3 `2955c58`, H2 `1671eec`, H1b `1ba75b1`). The review's proof-of-concept tests now run as
regression tests in `mise run check`.

| Finding                                  | Status                                                                                                                                                                                                                                                    |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1, F8 compile cost, cache               | Fixed (H1a): shape pre-check; budget-probe compile in a confined child (rlimits, empty env, wall-clock kill); bounded compile slots; single-flight loads; LRU cache. Full controls on Linux; macOS lacks RLIMIT_AS; Windows gets the wall-clock kill only |
| F2 build file/env exfiltration           | Fixed (H2): imports confined to the feature root and SDK; no loaders or attributes; compilers run isolated with empty env and limits                                                                                                                      |
| F3 host abort on small stacks            | Fixed (H1b): guests run on engine-owned 4 MiB-stack workers                                                                                                                                                                                               |
| F4 tenant starvation                     | Fixed (H1b): per-tenant caps (app + tenant) with round-robin queues; fairness counts jobs, not CPU                                                                                                                                                        |
| F5 reproducible builds / build-time code | Mitigated (H2): limits, clock/random denied at build time, reproducible bundle input. ~150 bytes of Wizer snapshot state still differ between builds (extism-js 1.7.0 limitation); bit-for-bit builds deferred to the Phase 3 build worker                |
| F6, F7 kernel/host-call accounting       | Fixed (H1b)                                                                                                                                                                                                                                               |
| F9, F10, F11                             | Fixed (H1b)                                                                                                                                                                                                                                               |
| F12 toolchain shadowing                  | Fixed (H2): pinned paths plus sha256 verification of upstream binaries; `node_modules/.bin` off PATH                                                                                                                                                      |
| F13 unsafe text                          | Fixed: schema patterns for `message`/`description` (H3); diagnostics escaped (H1b). Rendering escaping is the renderer's job                                                                                                                              |
| F14 JSON profile                         | Documented (H3); the host SDK must reject or replace lone surrogates (Phase 1)                                                                                                                                                                            |
| F15 duplicate keys                       | Fixed (H3) in Rust and TS                                                                                                                                                                                                                                 |

Benchmark on the hardened tree (same machine, quiet, `mise run bench:sandbox`): 1 guard p50/p95/p99
0.92 / 1.31 / 1.52 ms; 3 guards 2.23 / 2.79 / 3.47 ms; 16 threads 4,448 evaluations/s with 0
unavailable. The first load of a new module costs about 1.55 s because of the budget probe
(previously 0.19 s). Warm evaluation is not affected.

## 9. Next

Plan Phase 1 using the decisions in §7.
