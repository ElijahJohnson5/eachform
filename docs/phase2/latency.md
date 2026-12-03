# Phase 2 baseline: end-to-end guard latency

**Date:** 2026-12-03 · **Work package:** P2-C · **Branch:** `wp/p2c-runtime` · **Command:**
`mise run bench:guard-e2e` · **Harness:** `tests/bench/src/guard-e2e.ts` · **Spec:** §4.3, §5.3 ·
**ADR:** [0006](../adr/0006-pure-synchronous-guard-hooks.md) (100 ms per hook, 50 ms per guard)

The Phase 2 plan asks for an end-to-end guard latency baseline before storage adds load. This is
that baseline.

**Result.** On a quiet machine, a warm guarded operation costs **1.8 ms p50 and 3.1 ms p99 with one
guard**, and **2.9 ms p50 and 4.3 ms p99 with three guards**, paced at 50 rps. That is 3–4% of the
100 ms per-hook budget at p99. About half of the one-guard time is outside the sandbox. Almost all
of that half is on the SDK side; the runtime's HTTP, authentication and MAC take 0.05 ms.

The budget is at risk in one situation only: **a heavily overloaded host**. With a load average
of 30–80 on 16 logical CPUs (other agents compiling and testing on the same machine), p99 rose to
50–250 ms, and 0.1–9% of calls failed closed as `unavailable: timeout`. They never failed open.

## 1. What is measured

Each call takes the real production path. Nothing is mocked:

1. **`@adaptive/server` `guard.evaluate`** (source build, `--conditions=@adaptive/source`):
   - validates the input against the hook schema (`protocolSchema('job.beforeComplete@1.0.0.input')`,
     registered as the reference app registers it);
   - builds the envelope, validates it and serializes it with RFC 8785;
   - signs the request with HMAC-SHA256.
2. **The HTTP hop:** HTTP/1.1 over loopback with keep-alive (global `fetch`). The connection is
   plain HTTP, not TLS; see §6.
3. **The release `adaptive-runtime` binary:**
   - signature, timestamp and nonce checks;
   - envelope and hook-input validation against the installed contract;
   - per-tenant admission;
   - the sandbox, with a fresh Wasmtime instance per guard;
   - the response MAC.
4. **Back in the SDK:** the response MAC, the `evaluation-outcome` schema and the trace id are
   verified.

**The guard** is the reference `installation-compliance` bundle built by `mise run feature:bundle`
(2.49 MB QuickJS guest). The bench installs one copy for tenant `bench-1-guard`. It installs three
features with the same module (`installation-compliance`, `-2`, `-3`) for tenant
`bench-3-guards`. The input is a commercial $7,500 job with full evidence, so every guard runs all
of its checks and the hook's outcome is `allowed`.

**The runtime config** comes from the reference app's contract (`app_fieldservice`). The harness
writes it to `target/bench-guard-e2e/config` and starts the runtime on `127.0.0.1:7200` with a
throwaway key. It does not touch the shared stack.

**Splitting the time.** The runtime logs two timings per request at `info` level, in JSON:

- **`guard evaluated`** covers envelope decode and validation, admission and the sandbox. The
  tables call it **sandbox**.
- **`request`** covers the whole signed route, including authentication and the response MAC.

Over the total the SDK measured, each call splits into:

- **sandbox:** `guard evaluated`;
- **runtime HTTP/auth/MAC:** `request` − `guard evaluated`;
- **client + transport:** the SDK's total − `request`. This is SDK validation, serialization and
  signing, `fetch`, the loopback round trip, and the MAC and outcome checks.

Calls are paired with log lines in order. That is exact for sequential runs and for the paced runs,
which had no overlapping calls: every call was matched, as the `matched` column shows.

**Settings:** `BENCH_SECONDS=20` (1,000 paced calls per run), 2,000 calls per unpaced run, and 200
warm-up calls per tenant before measuring. Paced runs are open loop: each call starts on its
schedule, whatever is still in flight. Percentiles use the nearest rank on `(n − 1) · q`, the same
rule as `bench:sandbox`.

## 2. Machine and load

| Item     | Value                                                                        |
| -------- | ---------------------------------------------------------------------------- |
| CPU      | AMD Ryzen 7 9800X3D, 8 cores / 16 logical CPUs                               |
| Memory   | 31.3 GiB                                                                     |
| OS       | Linux 6.18.58.1-microsoft-standard-WSL2 (WSL2 on Windows)                    |
| Node     | v26.14.0 (SDK and harness)                                                   |
| Runtime  | `adaptive-runtime` 0.0.0, release profile (thin LTO, 1 codegen unit)         |
| Topology | SDK and runtime on the same machine, sharing its CPUs, over loopback         |
| Load     | Other agents were building and testing in parallel worktrees; see each table |

The harness records the 1-minute load average before and after every run. Three full runs were
made:

| Run       | Time (UTC)       | Load during the run                                                                                  | Use                     |
| --------- | ---------------- | ---------------------------------------------------------------------------------------------------- | ----------------------- |
| **Quiet** | 2026-12-03 10:12 | 1.3–1.8 for the four main scenarios. It rose to 6.3 during the 8-in-flight run and to 44 right after | **Baseline (§3–§4)**    |
| Loaded A  | 2026-12-03 07:45 | 8 → 35                                                                                               | Overload behaviour (§5) |
| Loaded B  | 2026-12-03 10:03 | 65 → 84                                                                                              | Overload behaviour (§5) |

The quiet run started only once the 1-minute load average had dropped below 3.

## 3. Warm latency (quiet run)

| Scenario                        | n    | p50 ms | p95 ms | p99 ms | max ms | Outcomes                | Load 1m   |
| ------------------------------- | ---- | ------ | ------ | ------ | ------ | ----------------------- | --------- |
| 1 guard, paced 50 rps, 20 s     | 1000 | 1.77   | 2.49   | 3.13   | 7.48   | 1000 allowed            | 1.8 → 1.3 |
| 1 guard, unpaced (sequential)   | 2000 | 1.58   | 1.82   | 2.24   | 4.09   | 2000 allowed            | 1.3 → 1.4 |
| 3 guards, paced 50 rps, 20 s    | 1000 | 2.88   | 3.53   | 4.31   | 6.42   | 1000 allowed            | 1.4 → 1.5 |
| 3 guards, unpaced (sequential)  | 2000 | 3.03   | 8.85   | 19.40  | 71.43  | 2000 allowed            | 1.5 → 1.8 |
| 1 guard, unpaced, 8 in flight ¹ | 2000 | 9.42   | 34.09  | 76.30  | 123.22 | 1992 allowed, 8 timeout | 1.8 → 6.3 |

¹ The load spike that followed started during this run, so it does not measure the runtime. In
loaded run A the same scenario gave 3.31 / 5.18 / 6.63 ms (p50/p95/p99), about 2,200 evaluations/s
with 0 failures (2,000 calls in 0.9 s).

The 3-guard unpaced run has a tail (p95 8.9 ms, max 71 ms) that the paced 3-guard run does not,
though its p50 matches. It ran in the 8 s just before that spike, which is the likely cause; the
1-minute load average reacts too slowly to show it. In loaded run A the same scenario's p95 was
4.1 ms.

### Where the time goes (quiet run; p50 in ms, shares of the mean total)

| Scenario               | Sandbox    | Runtime HTTP/auth/MAC | Client + transport | HTTP + auth share | Matched |
| ---------------------- | ---------- | --------------------- | ------------------ | ----------------- | ------- |
| 1 guard, paced 50 rps  | 0.87 (49%) | 0.05                  | 0.84               | 51%               | 1000    |
| 1 guard, unpaced       | 0.77 (49%) | 0.05                  | 0.75               | 51%               | 2000    |
| 3 guards, paced 50 rps | 1.95 (68%) | 0.05                  | 0.86               | 32%               | 1000    |
| 3 guards, unpaced      | 2.23 (73%) | 0.05                  | 0.75               | 27%               | 2000    |

What the split shows:

- **The non-sandbox cost is a fixed ~0.8–0.9 ms per hook,** however many guards run.
  - Nearly all of it is on the client side: Ajv validation of the input and the envelope, RFC 8785
    serialization, HMAC signing, `fetch`, the response MAC check and the outcome schema check.
  - The runtime's own HTTP parsing, signature and nonce checks, and response MAC cost 0.05 ms.
- **The sandbox part grows by about 0.55 ms per extra reference guard.** It includes the runtime's
  envelope and hook-input validation.
- **What to optimize first if latency ever matters.** For a one-guard hook, about half the time is
  HTTP plus authentication; for three guards, about 30%. The obvious targets are on the SDK side,
  such as validating the envelope only once. The protocol and the sandbox are not the place to
  start.

## 4. Cold start (quiet run)

| Scenario                                                                     | n   | p50 ms  | max ms  | Outcomes   |
| ---------------------------------------------------------------------------- | --- | ------- | ------- | ---------- |
| Runtime process start → healthy (config load, compile-budget probe, compile) | 3   | 1633.89 | 2076.33 |            |
| Fresh runtime + fresh Node: `createAdaptiveServer` → first decision          | 3   | 103.68  | 104.12  | 3 allowed  |
| Fresh Node, warm runtime: `createAdaptiveServer` → first decision            | 10  | 98.97   | 104.30  | 10 allowed |
| Fresh Node, warm runtime: first decision 1.5 s after start (warm-up done)    | 10  | 7.39    | 9.07    | 10 allowed |
| Fresh Node, warm runtime: second decision in the same process                | 10  | 3.33    | 3.55    |            |
| Fresh Node: module loading before host code runs                             | 10  | 85.50   | 91.13   |            |
| Fresh Node: process start → first decision                                   | 10  | 184.11  | 193.93  |            |

**The first guarded call in a fresh Node process takes about 100 ms, and it is allowed.** Nearly all
of that time is the DX1 connection warm-up: Node loads its HTTP client lazily, and the first
connection pays for that. ADR-0006 lets the warm-up wait run outside the hook budget, bounded at
1 s, so this call does not fail closed. Before DX1 it did fail closed (Phase 1 integration report,
F1).

- **After the warm-up:** the first decision takes 7.4 ms. JIT and validator paths are still cold.
  The second call takes 3.3 ms. Both are far inside the 100 ms per-hook budget.
- **A fresh runtime adds nothing visible to the first decision** (104 ms with a fresh runtime vs
  99 ms with a warm one). The runtime compiles every guard before it reports healthy, and a first
  instantiation costs about 1.5 ms (`bench:sandbox`).
- **Runtime start takes 1.6–2.1 s.** The H1a compile-budget probe (a resource-limited child
  process) and Cranelift compilation of the 2.49 MB guest dominate. It happens once per process
  and per configuration reload, never per request. The runtime answers 503 until it is ready, and
  the SDK fails closed during that time.

## 5. Under overload (loaded runs)

| Scenario                      | Run A p50 / p95 / p99 ms | Run A timeouts | Run B p50 / p95 / p99 ms | Run B timeouts |
| ----------------------------- | ------------------------ | -------------- | ------------------------ | -------------- |
| 1 guard, paced 50 rps         | 8.94 / 32.90 / 60.81     | 3 / 1000       | 16.56 / 145.23 / 255.09  | 92 / 1000      |
| 1 guard, unpaced              | 4.01 / 16.39 / 30.14     | 1 / 2000       | 6.83 / 27.27 / 43.64     | 1 / 2000       |
| 3 guards, paced 50 rps        | 6.63 / 24.94 / 51.05     | 1 / 1000       | 9.04 / 33.60 / 62.44     | 6 / 1000       |
| 3 guards, unpaced             | 2.91 / 4.14 / 8.40       | 0 / 2000       | 8.51 / 29.25 / 48.69     | 4 / 2000       |
| 1 guard, unpaced, 8 in flight | 3.31 / 5.18 / 6.63       | 0 / 2000       | 12.97 / 33.49 / 48.19    | 4 / 2000       |
| Load average (1 min)          | 8 → 35                   |                | 65 → 84                  |                |

- **Every failure was `unavailable: timeout`, and the operation was blocked.** No call was ever
  allowed by mistake or failed open.
- **The time is lost to CPU scheduling, not to any one component:**
  - In run B's paced one-guard run, client + transport has a p95 of 133 ms and the sandbox 24 ms.
    The Node event loop and the runtime's threads waited for CPU.
  - The runtime's own HTTP, authentication and MAC stayed at 0.09 ms p50 and 0.2 ms p95 even
    under overload.
- **Paced runs suffer more than unpaced ones.** A call that arrives after an idle gap finds cold
  caches and descheduled threads.
- **Cold starts suffer too.** In run B the fresh-Node first decision reached 505 ms p50, and two
  fresh processes failed closed (`timeout`):
  - one whose warm-up ran past its 1 s bound (1.55 s in all);
  - one whose first call came after the warm-up had finished and still overran its 100 ms
    deadline (186 ms).
- **What this means for deployment:**
  - The latency budget assumes the host and the runtime get CPU when they need it.
  - Give the runtime sidecar its own CPU share (a container CPU request or reservation). Do not
    let batch work starve the host process that runs guarded operations.
  - Monitor the SDK's `unavailable` rate.

## 6. Against the budget and Phase 0

**The budget (ADR-0006): 100 ms per hook, including the host-to-runtime call; 50 ms per guard.**

| Quiet run, paced 50 rps | p99 ms | Share of 100 ms | Headroom ms |
| ----------------------- | ------ | --------------- | ----------- |
| 1 guard                 | 3.13   | 3.1%            | 96.9        |
| 3 guards                | 4.31   | 4.3%            | 95.7        |

At the measured rate of about 0.55 ms per guard, eight reference guards (the per-hook cap) would add
roughly 3 ms. The budget leaves room for real hosts, where the runtime is a separate container
reached over a private network, and for larger guards.

**Phase 0 sandbox numbers** (`docs/phase0/sandbox.md`: the gate run §3, and §11 after H1b). These
measure the sandbox in-process, without SDK, HTTP or authentication.

| Scenario (p50 / p95 / p99 ms) | Phase 0 gate       | After H1b          | End to end, quiet run (this report) | Added by the full path (p50) |
| ----------------------------- | ------------------ | ------------------ | ----------------------------------- | ---------------------------- |
| 1 guard, paced 50 rps         | 0.61 / 1.00 / 1.19 | 0.79 / 1.13 / 1.30 | 1.77 / 2.49 / 3.13                  | ~1.0                         |
| 3 guards, paced 50 rps        | 1.78 / 2.36 / 2.72 | 2.15 / 2.65 / 2.92 | 2.88 / 3.53 / 4.31                  | ~0.7–1.1                     |
| 1 guard, unpaced              | 0.55 / 0.75 / 1.03 | 0.71 / 0.88 / 1.15 | 1.58 / 1.82 / 2.24                  | ~0.9                         |

The full path adds about 1 ms at p50 and 1.4–1.9 ms at p99 on top of the sandbox. The sandbox's
own share agrees with Phase 0. The runtime-side `guard evaluated` time was 0.77–0.87 ms for one
guard. That is the H1b sandbox p50 plus about 0.05 ms of envelope and hook-input validation.

A same-day `bench:sandbox` re-run was made right after the quiet run (`BENCH_SECONDS=20`). It
started inside the next load spike, which rose from 6 to 44. It matches Phase 0 only where the
spike did not reach:

- unpaced one guard with fuel: 0.71 / 0.88 / 1.14 ms;
- the paced runs, by contrast, measured 1.59 / 11.5 / 20.9 ms for one guard.

Its paced numbers are therefore not comparable and are not used here.

## 7. Limitations

- **Same machine.** The SDK and the runtime share 16 logical CPUs over loopback. A real deployment
  adds a private-network round trip, typically 0.1–0.5 ms in one zone, but removes the CPU sharing.
- **Plain HTTP, not TLS.** The SDK's `https:` client (TLS 1.3, X25519MLKEM768; H5) pays a handshake
  once per keep-alive connection. That cost is not measured here.
- **WSL2.** Timer and scheduler behaviour can differ from bare-metal Linux.
- **The 3-guard case runs one module three times.** Each guard is a separate feature and a fresh
  instance, but the cached compiled module is shared. Three different modules would cost the same
  per call, but use more compile time and memory at start.
- **The breakdown relies on runtime log timings,** rounded to 1 µs. Runtime JSON logging at `info`
  level is on throughout, as in the container image, so its cost is included.
- **Loaded runs reflect this machine's conditions** and are not a controlled stress test. They show
  behaviour under overload, not capacity.

## 8. Reproduce

```sh
mise run bench:guard-e2e                     # feature bundle + release runtime + the driver
BENCH_SECONDS=30 BENCH_UNPACED=5000 mise run bench:guard-e2e
```

The other knobs are `BENCH_COLD_RUNS` (default 10), `BENCH_RUNTIME_RESTARTS` (3),
`BENCH_RUNTIME_PORT` (7200) and `BENCH_RUNTIME_BIN`. Raw results, including every cold sample,
are in `target/bench-guard-e2e/results.json`. Run it when the machine's load average is low: the
harness records the load, but it does not wait for it to drop.
