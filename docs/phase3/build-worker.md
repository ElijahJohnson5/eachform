# Build worker (P3-B)

**Status:** implemented on `wp/p3b-build-worker` · **Date:** 2026-12-03 · **Spec:** §3 (build
plane), §5.1, §9, §11 · **Contracts:** [phase3-shared-contracts.md](../plans/phase3-shared-contracts.md)
§2, §3, §9 · **Code:** `crates/build-worker`, `infra/build-worker`

`adaptive-build-worker` turns an untrusted **source bundle** and a **contract bundle** into an
**artifact**: the files, an unsigned descriptor and a build report. Untrusted source never runs on
the worker's host. Every step that touches it runs in a **fresh Docker container** of the pinned
build image (user decision, 2026-12-03). The worker holds no signing keys and no database
credentials. It only sees the leased job and talks to the control plane through the build-worker
API.

```sh
mise run build-worker:image   # the pinned, offline toolchain image (prints its id)
cargo run -p adaptive-build-worker -- build \
  --src examples/features/installation-compliance \
  --contract apps/reference-field-service/adaptive/contracts/fieldservice.contract.json \
  --out target/p3b-build --app fieldservice
cargo run -p adaptive-build-worker -- run --control-plane http://127.0.0.1:8481 \
  --credential-file <file with ADAPTIVE_BUILD_WORKER_TOKEN>
mise run build-worker:test    # unit, lease-loop, pipeline and hostile tests (needs Docker)
```

## Pipeline

| Stage      | What runs where                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `validate` | **Host, data only.** Source bundle rules (below). The manifest template (`feature.json`). The contract decodes and its schemas compile. Every JSON file parses strictly and is canonicalized (RFC 8785). The fixtures decode. Then the provisional artifact (manifest, UI trees, storage, no modules yet) goes through the runtime's own bundle verification against the contract (`verify_feature_bundle` with no engine).                                                                                                                      |
| `compile`  | **Containers.** (1) Bundle: `node` calls the SDK's `bundleGuard` for each guard. (2) Compile: `sh` runs extism-js (Wizer runs the guard's top-level code here) and wasm-opt, with the clock frozen and randomness fixed. The output is collected strictly. **Host:** the final artifact is verified again, and every module loads through `SandboxEngine::load` (shape pre-check, compile-budget probe). With the reproducibility check, a second pair of fresh containers builds the same source in parallel and the module bytes are compared. |
| `test`     | **Host, runtime sandbox.** `tests/acceptance.json` runs against the verified artifact through `evaluate_hook` with the runtime's default limits, capped by the hook's `deadlineMs` (the production budget).                                                                                                                                                                                                                                                                                                                                      |

The artifact's JSON files are written in canonical form, so the raw digest of every file (what
the descriptor and the blob store use) equals its protocol digest. `manifest.json` is a protocol
`feature-manifest` whose file refs point at `ui/*.json`, `storage.json`, `tests/acceptance.json`
and `hooks/<name>.wasm`. The descriptor follows contracts §3. `toolchain` records `extism-js`,
`binaryen`, `guest-sdk` (a digest of the SDK files baked into the image) and `image` (the image
id). Nothing else from the host goes into the descriptor or the report.

A failure in an early stage skips the later ones (`skipped`). Docker and image failures, and
cancellation, are **retryable**: the build is not completed and the lease expires, so the control
plane can lease it again. Every other failure is the source's own, and the worker completes the
build as `failed` with the report.

## Isolation flags

`crates/build-worker/src/sandbox/mod.rs` creates each container with `docker create` and runs it with
`docker start --attach` (H7, P3X-10): a failure before the container ran is Docker's (retryable),
and once it ran, its own exit code from `docker inspect` (`State.StartedAt`, `State.ExitCode`) is
the build's, including 125-127, which `docker run` also uses for its own failures. Each flag and
why:

| Flag                                                                           | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--name adaptive-build-<random>`, `--label dev.adaptive.build-worker=<worker>` | The name lets the worker kill and remove its own container. After every run the worker runs `docker rm -f` and confirms the name is gone. The label value is the worker's id (`run --worker-id`; `build-<uuid>` for one-off `build`): at start-up `run` removes every container with its label, the leftovers of a previous run that died (P3X-2). Give each worker a stable, unique `--worker-id`                                                                                                                                                              |
| `--pull never` and the image **id**                                            | Only the locally built, pinned image runs, never a registry lookup or a moved tag                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--network none`                                                               | No network at all: only `lo`. No exfiltration, no downloads, no callbacks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `--read-only`                                                                  | The image's root filesystem cannot be changed, including the toolchain and the SDK (closes the swap-after-hash-check gap from sandbox.md §1)                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `--cap-drop ALL`                                                               | No capabilities: no chown, mknod, raw sockets, ptrace and so on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--security-opt no-new-privileges`                                             | setuid binaries and file capabilities cannot raise privileges                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Default seccomp (never `unconfined`)                                           | Docker's syscall allow-list. The compile step uses the same list with `getrandom` failing with `ENOSYS` (`infra/build-worker/seccomp-compile.json`; see Reproducibility)                                                                                                                                                                                                                                                                                                                                                                                        |
| `--ipc none`                                                                   | Private IPC namespace without `/dev/shm`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `--pids-limit 256`                                                             | Bounds processes and threads (fork bombs; Node, esbuild and Wasmtime threads fit easily)                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `--memory 1536m` = `--memory-swap`                                             | Hard memory cap with no swap, so a memory flood is killed instead of thrashing the host                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `--cpus 2`                                                                     | One build cannot starve the host or other builds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `--ulimit core=0`, `nofile=1024`, `fsize=64 MiB`                               | No core dumps (they could leak memory to disk), bounded open files, and no single file the build writes (in `/tmp` or `/out`) may exceed 64 MiB                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--ulimit cpu=<n>` (`RLIMIT_CPU`)                                              | CPU seconds per process: what `--cpus` allows over the in-container wall clock ((180 + 15) s × 2 = 390 s by default). Enforced by the kernel, worker or no worker (P3X-2)                                                                                                                                                                                                                                                                                                                                                                                       |
| `--entrypoint /opt/adaptive/bin/bounded <limit + 15> <program>`                | Every step runs under the image's wrapper (`infra/build-worker/bounded.sh`): GNU `timeout --signal=KILL` is the container's PID 1 and kills the step 15 s after the worker's own limit. When PID 1 exits, the kernel kills everything else in the container, so a container ends by itself even when its worker was SIGKILLed, OOM-killed or crashed (P3X-2). Processes in the container cannot signal PID 1. `timeout` runs on the real clock: the compile step's `LD_PRELOAD` (libfaketime) is passed as `ADAPTIVE_STEP_PRELOAD` and applied to the step only |
| `--user <worker uid>:<gid>` (65532 if the worker is root)                      | Never root in the container. The worker's own uid owns what the build writes, so the worker can always remove it, even if the build changed permissions                                                                                                                                                                                                                                                                                                                                                                                                         |
| Generated read-only `/etc/passwd`                                              | Gives that uid a home (`/home/build`). extism-js finds its Wasmtime cache directory through `getpwuid`                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `--tmpfs /tmp:size=256m,noexec,nosuid,nodev`                                   | Scratch space for the bundler and the compiler. Size-limited and counted against the memory cap, nothing executable                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `--tmpfs /home/build:size=64m,noexec,nosuid,nodev,mode=0700`                   | The Wasmtime cache, the same way                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `--mount …,dst=/src,readonly`                                                  | The input: the source files, written fresh by the worker after validation (`0644`/`0755`), and nothing else                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `--mount …,dst=/out`                                                           | The only writable bind mount: a fresh, empty directory inside a `0700` parent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `--log-driver none`                                                            | Output reaches the worker only through the attached pipes, which keep at most 64 KiB each. Nothing piles up in the daemon's logs                                                                                                                                                                                                                                                                                                                                                                                                                                |
| No `--env` from the worker                                                     | The container sees only the image's own environment (`PATH`, `HOME`, `TMPDIR`, `ADAPTIVE_GUEST_*`, `SSL_CERT_FILE`, `HOSTNAME`), plus `PATH`/`ADAPTIVE_STEP_PRELOAD` (`LD_PRELOAD` for the step)/`FAKETIME` constants for the compile step                                                                                                                                                                                                                                                                                                                      |
| `--no-healthcheck`, `--hostname build`, `--workdir /tmp`                       | No inherited behaviour from the image, and no host name leak                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Compile step only: `--device /dev/zero:/dev/urandom:r`                         | Deterministic randomness (see Reproducibility). Harmless device, read-only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Wall clock** (default 180 s, `--timeout-secs`)                               | The worker kills the container (`docker kill`), not the attached client, then removes it. Cancellation (lease lost, shutdown) does the same. The in-container limit (`bounded`, 15 s later) is the backstop when the worker is gone                                                                                                                                                                                                                                                                                                                             |

**Output removal** (`remove_tree`, P3X-5). The build runs as the worker's uid when the worker is
not root, so it can take permissions away from directories it created under `/out`. Output
directories are removed with a depth-unlimited, non-recursive walk that holds one directory
descriptor at a time: each directory is opened with `O_DIRECTORY | O_NOFOLLOW` relative to its
parent and made `0700` before it is read, entries are classified without following links and
unlinked, and the walk climbs back through `..`. A removal that still fails is logged as an error.

**Output collection** (`collect_output`). The container has exited and been removed, so the tree
is static. It is walked with `lstat`, and a directory is entered only after it was checked to be a
real directory. Files are opened with `O_NOFOLLOW | O_NONBLOCK` and checked on the descriptor
(same inode, still one link). The walk refuses:

- symlinks, hard links (`nlink > 1`) and special files;
- any name other than the expected ones, and any expected file that is missing;
- more than 64 entries or nesting deeper than 2;
- more than 32 MiB in a file or 64 MiB in total.

Inside the image, the SDK's own limits still apply: `ulimit` on the bundler and the compilers,
import confinement, and hash-checked compilers.

## Hostile tests

Results of `crates/build-worker/tests/hostile.rs` on 2026-12-03 (Docker Desktop 4.92, engine
29.8.0, WSL2). All pass; each asserts the stage that failed, the diagnostic code, a sanitized
report (no temp dir, `$HOME`, checkout path or `/opt/adaptive`) and that no container with its
label is left.

| Attack                                                                                                                     | Result                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Paths `../escape.ts`, `hooks/../../x`, `/etc/…`, backslash, hidden, 5 levels, `.js`                                        | `validate` fails with `source.path_invalid` in under 1 ms. No container is started                                                                 |
| `package.json`, `scripts/x.ts`, case collision `Feature.json`, missing `feature.json`                                      | `source.unexpected_file`, `source.path_invalid` or `source.missing_feature`                                                                        |
| 73 files; a 256 KiB + 1 file; 1.3 MB in total; a NUL byte                                                                  | `source.too_many_files`, `source.file_too_large`, `source.too_large`, `source.not_text`                                                            |
| Template naming `hooks/lib/../../feature.ts`, another feature id, a hook range the contract does not admit                 | `manifest.invalid` or `manifest.contract` (the runtime's rule: "range `^2.0.0` does not admit the contract's 1.0.0")                               |
| `import 'node:fs'`, `'lodash'`, `'../feature.json'`, `'../../../etc/passwd.ts'`, `'/etc/…'`, `await import()`, `require()` | `compile` fails in the bundle step (`compile.failed`), with the bundler's message located at `hooks/before-complete.ts:2:…`                        |
| Top-level `while (true) {}` (runs in Wizer at build time)                                                                  | `compile.timeout`: killed at the 25 s test limit (26.2 s total), container removed                                                                 |
| Top-level memory flood                                                                                                     | `compile.failed` after 8.9 s ("Couldn't create wasm from input"): the engine's allocation fails inside the memory cap                              |
| Top-level `Http.request`, `Date.now()`, `Math.random()`, `throw`                                                           | `compile.failed`: "`wizer.initialize` function trapped" / "Date.now is not available to guards" / the guard's message, with `/src/` paths stripped |
| Compromised toolchain: TCP to 1.1.1.1, DNS                                                                                 | Not connected, not resolved. Interfaces: `lo` only                                                                                                 |
| Compromised toolchain: privileges                                                                                          | uid ≠ 0, `CapEff` and `CapBnd` 0, `NoNewPrivs` 1, `Seccomp` 2 (filter). Environment keys ⊆ the image's own                                         |
| Compromised toolchain: writes to `/`, `/etc/passwd`, `/src`, `/opt/adaptive`, `/usr/bin`, `/proc/sys`, `/sys`              | All fail (`EROFS`/`EACCES`). Filling `/tmp` stops at `ENOSPC`                                                                                      |
| Compromised toolchain: symlink to `/etc/passwd` and hard link in `/out`, 5,000 files, a 40 MiB file                        | `output.symlink`, `output.hardlink`, `output.too_many_files`, `output.too_large`                                                                   |
| Compromised toolchain: a 100 MiB file in `/out`                                                                            | The writer is stopped at the 64 MiB `fsize` limit                                                                                                  |
| Compromised toolchain: process flood                                                                                       | Spawning stops with `EAGAIN` below 256 processes. A shell fork bomb is contained and killed at the wall clock                                      |
| Cancellation                                                                                                               | The container is killed within the poll interval and removed                                                                                       |

`tests/pipeline.rs` builds the example end to end. It checks the descriptor, the manifest, every
digest and size, reproducibility, and that two independent builds give the same manifest and
files. It also checks that failing fixtures fail the build. `tests/lease_loop.rs` is listed under
"Lease loop".

The Docker-backed tests run only with `ADAPTIVE_BUILD_WORKER_DOCKER_TESTS=1`
(`mise run build-worker:test`). In `mise run check` (`rust:test`) they skip themselves, because
the gate does not require Docker or the image. One full run takes about 40–60 s. In one of five
full runs the lease-loop test with a real build failed while other agents loaded the machine, and
it passed alone and in the next runs. The likely cause is the 50 ms production guard budget in a
debug build under heavy load; keep an eye on it in CI.

## Reproducibility

**Outcome: reproducible.** Guard modules are bit-for-bit identical across fresh containers and
across independent builds, and the report records `reproducible: true`.

- **Cause** (Phase 0 finding 5): extism-js 1.7.0 runs Wizer with the real WASI clock and
  `random_get`, and the engine seeds itself during pre-initialization.
- **Measurement:** the memory image of two builds of the same bundle was compared with a section
  and data-segment diff:

  | Run with          | Memory-image bytes that differ                                                                                                  |
  | ----------------- | ------------------------------------------------------------------------------------------------------------------------------- |
  | Nothing changed   | 125–184, 3–6 bytes of length drift in the data section                                                                          |
  | Randomness fixed  | 70, in 13 runs: `timespec` values (seconds `0x6b118f..` = December 2026, nanoseconds), a 10-character id string, hash-like runs |
  | Clock frozen only | 48, in 6 runs: 16-byte hash seeds and 8-byte PRNG state                                                                         |
  | **Both**          | **0**: identical files                                                                                                          |

- **Fix, compile step only:**
  - **Clock:** libfaketime 0.9.10 is preloaded (`LD_PRELOAD`) with `FAKETIME="2000-01-01 00:00:00"`,
    an absolute value that freezes the realtime and monotonic clocks Wizer exposes.
  - **Randomness:** the seccomp profile makes `getrandom` fail with `ENOSYS`. Rust's std and the
    `getrandom` crate then fall back to `/dev/urandom`, which is `/dev/zero` in this container.
  - **Why not the bundle step:** Node's OpenSSL DRBG refuses zero entropy (it asserts at start),
    and the bundle step does not need it. That is why the build runs as two containers instead of
    the SDK's single `buildGuard`. The compile step uses the SDK's interface file and its pinned
    `wasm-opt` flags.
  - **Guard semantics** do not change: the guest prelude already stubs `Date`/`Math.random`, and
    `--raw` guests now replay the same PRNG state in every build.
- **Evidence:** two builds in fresh containers (the built-in check) and two separate CLI runs give
  the same `hooks/before-complete.wasm` (`sha256:a594f241…cf20`) and the same `manifest.json`
  (`sha256:5421c7d8…e355`). The **artifact digest** still differs per build: the descriptor
  names its build run and report (whose durations vary), as contracts §3 intends. The image is
  reproducible too (`build-worker:image`: `SOURCE_DATE_EPOCH=0`, no provenance, rewritten
  timestamps). A `--no-cache` build reproduced image id `sha256:c1e26a3d…94fe`.
- **Caveats:**
  - The vendored seccomp profile is moby/profiles `9ee3204` (2026-11-10). Docker's built-in
    default may differ slightly by engine version.
  - Reproducibility is per image id: a different toolchain gives different bytes. The check
    always runs two builds in parallel; `--no-reproducibility-check` records `null`.

## Source layout rules (for P3-P's protocol README)

A source bundle (contracts §2) must meet every rule below. The worker checks them all before any
container starts (`crates/build-worker/src/source/`).

- **Document:**
  - strict I-JSON (no duplicate members), at most 2 MiB, nesting depth 2;
  - a closed object `{ protocol: 1, feature, files }`, where `feature` is a protocol `featureId`;
  - file contents are standard base64 with padding;
  - `sourceDigest` is the sha256 of the canonical (RFC 8785) document.
- **Paths:**
  - 1–4 segments, at most 160 bytes, each segment at most 64 bytes;
  - each segment is `[A-Za-z0-9_-]+` runs joined by single dots (the protocol's `bundlePath`
    syntax), so `.`, `..`, empty segments, hidden files, absolute paths and backslashes are
    impossible;
  - unique ignoring ASCII case, and no path may also be a directory of another path.
- **Extensions:** `.json`, `.ts`, `.md`.
- **Limits:** at most 64 files, 256 KiB per file and 1 MiB decoded in total. Every file is UTF-8
  without NUL.
- **Layout:**

  | Path                                 | Required | What                                                         |
  | ------------------------------------ | -------- | ------------------------------------------------------------ |
  | `feature.json`                       | one of   | Manifest template                                            |
  | `manifest.json`                      | one of   | Built manifest of a declarative bundle (ADR-0017)            |
  | `storage.json`                       | no       | `feature-storage` document                                   |
  | `ui/<name>.json`                     | no       | `ui-tree` documents. No subfolders. `<name>` is the panel id |
  | `pages/<name>.json`                  | no       | Page `ui-tree` documents of a declarative bundle             |
  | `regions/<name>.json`                | no       | Region layout `ui-tree` documents (ADR-0031)                 |
  | `navigation/<name>.json`             | no       | Menu profile `ui-tree` documents (ADR-0041)                  |
  | `hooks/<name>.ts`, `hooks/**/<x>.ts` | no       | Guard entry points (directly in `hooks/`) and helpers        |
  | `tests/acceptance.json`              | no       | Acceptance fixtures                                          |
  | `**/<name>.md`                       | no       | Documentation. Never built or shipped                        |

  Anything else is refused (`source.unexpected_file`): `package.json`, `tsconfig.json`, other
  JSON files, `.ts` files outside `hooks/`, and so on.

- **Imports:** guards may import only `@adaptive/guest` and relative `.ts` files under the source
  root. The SDK's bundler enforces this in the bundle step.
- **Manifest template** (`feature.json`): a `feature-manifest` whose file members name source
  files:
  - `ui`: slot → `ui/<name>.json`, or `regions/<name>.json` for a region layout (ADR-0031: a
    plan with a layout and guards lowers it there);
  - `logic`: hook → `hooks/<name>.ts`, one source per hook, built to `hooks/<name>.wasm`;
  - `storage`: `"storage.json"`, required if and only if the file exists;
  - `tests`: optional, `"tests/acceptance.json"`; the manifest references the fixtures whenever
    the file exists.
  - `id` must equal the bundle's `feature`. Everything else must pass the protocol's
    `feature-manifest` rules on the built manifest.
- **Declarative bundle** (`manifest.json`, ADR-0017, `crates/build-worker/src/declared.rs`): the
  bundle `eachform plan build` writes. Exactly one of `feature.json` and `manifest.json` is
  present (both: `source.unexpected_file`; neither: `source.missing_feature`). The built manifest
  must decode as a `feature-manifest` with the bundle's `id`, have no `logic`, and the bundle
  holds exactly the files it pins (plus `.md`), no `hooks/`. Nothing is compiled and no
  container runs; `validate` canonicalizes every JSON file, and the runtime's verification checks
  each pinned digest against the canonical bytes, so a changed page is refused
  (`manifest.contract`). The manifest is passed through unchanged, so the descriptor's
  `manifest.digest` is the digest `plan build` printed; the report adds the info diagnostic
  `manifest.declarative` naming it. `reproducible` is `null` (nothing to rebuild).
- **Packing a directory** (`SourceBundle::from_dir`, what `adaptive feature push <dir>` should
  send): walk without following symlinks and take the layout files. Skip hidden entries,
  `node_modules/`, `dist/`, `*.test.ts` and anything off the layout. A symlink or special file on
  the layout is an error.

## Acceptance fixture format (`tests/acceptance.json`)

The rules (`crates/build-worker/src/acceptance.rs`):

- **Document:** strict I-JSON, a closed object, at most 256 KiB and nesting depth 32, at most 100
  cases, case names 1–120 characters and unique.
- **Guard case:**
  - `input` must validate against the hook's input schema in the contract;
  - the envelope gets the contract's app and environment, the hook's version and a fixed trace
    id; `context` defaults to tenant `acceptance-tenant` and actor `acceptance-user` with no roles;
  - it passes when `allowed` matches, and `reasonCode` (if given) equals the first denial's;
  - an unavailable outcome never passes.
- **UI case:** `slotContext` must validate against the slot's context schema, and the feature's
  panel for the slot must have the id `expect.panel` (`null` = none).
- **Results:** each case becomes a report test with `expected` and `actual`. `actual` is
  `{allowed, reasonCode?}`, `{unavailable, detail}`, `{panel}` or `{error}`.

```json
{
  "protocol": 1,
  "guards": [
    {
      "name": "a commercial job over $5,000 with two photos is denied",
      "hook": "job.beforeComplete",
      "context": { "tenantId": "tenant-a", "actor": { "id": "user-1", "roles": ["technician"] } },
      "input": { "job": { "...": "..." }, "evidence": { "...": "..." } },
      "expect": { "allowed": false, "reasonCode": "compliance.photos_missing" }
    }
  ],
  "ui": [
    {
      "name": "the job sidebar shows the inspection panel",
      "slot": "job.details.sidebar",
      "slotContext": { "jobId": "job-1" },
      "expect": { "panel": "inspection-panel" }
    }
  ]
}
```

`examples/features/installation-compliance/tests/acceptance.json` has 7 guard cases (both
allowed paths and all three denial reasons, at and above the threshold) and 1 UI case.

**Diagnostic codes** in the report:

| Prefix                 | Codes                                                                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `source.*`             | `invalid`, `path_invalid`, `unexpected_file`, `too_many_files`, `file_too_large`, `too_large`, `not_text`, `missing_feature` |
| `manifest.*`           | `invalid`, `contract`                                                                                                        |
| `contract.*`, `json.*` | `invalid`                                                                                                                    |
| `tests.*`              | `invalid`, `missing` (warning), `failed`                                                                                     |
| `compile.*`            | `failed`, `rejected` (with file and line), `output`, `timeout`, `killed`, `not_reproducible` (info)                          |
| `output.*`             | `symlink`, `hardlink`, `special_file`, `unexpected`, `missing`, `too_many_files`, `too_large`, `too_deep`, `unreadable`      |
| Other                  | `artifact.invalid`, `internal`, `internal.sandbox` (retryable), `report.truncated`                                           |

Messages are sanitized: absolute paths become `<path>` (with `/src/` stripped), control and
bidirectional characters are escaped, a message is at most 500 bytes (the protocol's `message`
limit is 500 code points), and a report has at most 50 diagnostics. A diagnostic's `file` is set
only when it is a protocol `bundlePath` (a source or artifact path); any other location (a
compiler's temporary file, say) is quoted in the message instead, and line 0 is dropped.

## Lease loop

`crates/build-worker/src/control/` follows the API as P3-M implemented it
(`apps/management/src/actions/build_worker.rs`, merged 2026-12-03):

- **Lease:** `POST lease` (`build-lease-request`) returns 200 or 204. The 200 body is decoded as
  the protocol's `build-lease` document (`adaptive_protocol::decode`: limits, parse, schema,
  semantic), and the build run id must also be a lower-case UUIDv7, since it becomes a path
  segment.
- **Heartbeats:** every 10 s during the build and the uploads. A `409` cancels the build (its
  container is killed) and nothing is completed.
- **Blobs:** `PUT builds/{id}/blobs/{digest}` with the lease token in `x-adaptive-lease-token`,
  for every artifact file and the canonical report.
- **Completion:** `POST complete` (`build-complete-request`: `leaseToken`, `outcome`,
  `descriptor?`, `report: {digest, size}`). The report reference is the SHA-256 and length of the
  exact bytes uploaded, and the descriptor's `build.report` is the same reference.
- **Retries:**
  - network errors, `429` and `5xx` are retried with exponential backoff (250 ms up to 30 s,
    ±25 % jitter, 5 attempts);
  - polling without a job waits 2 s; lease errors back off;
  - other `4xx` are permanent.
- **Concurrency:** one build at a time.
- **Shutdown:** the first SIGTERM/SIGINT drains (the running build finishes and completes) for
  at most `--drain-secs` (default 20 s); after that, or on a second signal, the build is
  cancelled (its containers killed) and the worker exits (P3X-2). Keep the drain below the
  orchestrator's stop grace period.
- **Start-up:** `run` removes every container labelled with its worker id before it leases
  anything (leftovers of a run that died).
- **Credentials:**
  - the credential comes from a file and is never logged, and neither are lease tokens;
  - `http://` is accepted only for loopback (`--allow-plain-http` for a private dev network);
  - `https://` uses rustls with the aws-lc-rs provider, TLS 1.3 cipher suites and X25519MLKEM768
    only (ADR-0010), trusting the system roots or `--ca-file`.

Tests: `tests/lease_loop.rs` runs against an in-test fake of that API, which checks the token
header, the report reference and every descriptor blob. It covers completion, transient `503`/`502`
retries, a lost lease, abandoned environment failures, failed builds, malformed leases (unsafe
id, unknown member, not an object), drain and cancel, and a real Docker build through the loop.

**Smoke against the real control plane** (own stack `adaptive-p3b`: Postgres 54480, S3 8480,
management 8481, 2026-12-03):

1. `management:seed`.
2. Register and activate the reference contract (as `fieldservice`/`development`).
3. Push the example as draft revision 1.
4. Start a build.
5. `adaptive-build-worker run` leased it, built it (validate 98 ms, compile 12.1 s, test 14 ms,
   reproducible) and completed it.

Management checked the descriptor and every blob, and recorded build `succeeded` with artifact
`sha256:6ba6e605…37aa`. Approving it returned 503, because this stack has no signing key yet
(P3-P).

P3-W reran the loop with the canonical bodies and real signing (own stack `adaptive-p3w`): the
worker leased, built (validate 26 ms, compile 16.9 s, test 27 ms, 8 tests, reproducible) and
completed; management approved, installed and published the artifact, and every envelope verified
against the trust root. Transcript: [management.md](management.md#smoke-2026-12-03-adaptive-p3w-stack).

## Timings

Debug build of the worker, the example feature (one guard, 2.5 MB module):

| Stage      | Time                                                                                                                                                                                                                                             |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `validate` | 75–275 ms                                                                                                                                                                                                                                        |
| `compile`  | 5.5–16 s. Each container start is about 0.5–1 s; bundle about 1 s; Wizer + wasm-opt about 3 s; host verification (probe + compile of the module) about 1–2 s. The reproducibility rebuild runs in parallel and adds about 1 s on an idle machine |
| `test`     | 8–65 ms for 8 cases                                                                                                                                                                                                                              |

The range is machine load: several agents shared the host.

## Canonical protocol types (P3-W)

The worker now speaks `adaptive-protocol`'s types end to end (`src/report.rs` re-exports them):

- **Source bundle:** `SourceBundle`; contents use the protocol's canonical padded base64
  (`adaptive_protocol::encoding`), and the bundle passes the protocol's `source-bundle` checks
  after the worker's layout rules (the limits above are the protocol's).
- **Report:** `BuildReport` with `BuildStage { name: StageName, … }`, `TestResult`
  (`expected`/`actual` optional, names at most 128 characters) and protocol `Diagnostic`s. The
  report is checked against the protocol before upload.
- **Descriptor:** `ArtifactDescriptor` with `BlobRef`/`DigestRef`/`ManifestRef` and
  `BuildProvenance`. Artifact paths are 1–4 segments ending in `.json` or `.wasm`. A descriptor
  that fails the protocol's checks fails the build with `artifact.invalid` instead of being sent.
- **Control plane bodies:** `BuildLease`, `BuildLeaseRequest`, `BuildHeartbeatRequest`/`Response`,
  `BuildCompleteRequest`. The build run id is a UUIDv7.
- **Caps:** one artifact file (and one blob upload) is at most 32 MiB,
  `adaptive_protocol::MAX_BLOB_BYTES` (also the schemas' `blobRef.size` maximum and the runtime's
  `sandbox::MAX_MODULE_BYTES`); one build's outputs at most 64 MiB. Management uses the same caps
  (it allowed 16 MiB per blob before, so a valid 17–32 MiB module could not have been uploaded).

## Runtime API added (`crates/runtime`, own commit)

`installations::verify_feature_bundle(dir, id, contract, engine: Option<&SandboxEngine>)` runs
the per-feature checks of `Installations::load` on one bundle directory. Without an engine, the
guards are skipped. `installations::contract_schemas(contract)` compiles a contract's schemas
with the runtime's options. `LoadedFeature::{manifest, guard, panel}` are new accessors.
`load_feature` delegates to the new `load_feature_dir`; local mode is unchanged.

## Residual risks and open items

- **Docker socket.** Access to it is root-equivalent on the worker's host. Run the worker on a
  dedicated VM or host with nothing else on it (spec §3: separate credentials and network).
  Rootless Docker, or a runtime such as gVisor (`--runtime runsc`), would add a kernel boundary.
  That has not been evaluated here.
- **`/out` is a bind mount.** Each file is capped at 64 MiB by `fsize`, and the run is time-bound,
  but the number of files written during a run is not. A build could write about 64 MiB × files
  until the wall clock. The collector refuses the result, and the directory is removed. Production
  should put the worker's temp directory on a size-limited filesystem (or a quota). A tmpfs `/out`
  is not possible because the worker must read it after exit.
- **Platforms.** The image is linux/amd64 only.
- **Image id.** The worker records the local image id. A registry digest is only known after a
  push.
- **Seccomp profile drift.** The vendored profile (compile step) should be refreshed when the
  Docker engine is upgraded.
