# Phase 3 gate report

**Date:** 2026-12-03 · **Commit:** `main` at the `phase3-gate` tag · **Spec:** §3 (Topology),
§5.1, §6, §7, §8, §10, §11, §14 Phase 3, §15 · **Plan:** [phase3-plan.md](../plans/phase3-plan.md)

**Recommendation: pass the Phase 3 gate.** The reference app now runs against a runtime that pulls
signed snapshots from the control plane.

- A feature pushed as a draft is built in an isolated container and approved by its exact digest.
  It is then installed for one tenant. The runtime verifies and activates the signed generation
  atomically and acknowledges it. The management UI shows desired and active state.
- Rollback, a control-plane outage within the lease, lease expiry, the local kill switch, a
  runtime outage and a tampered snapshot all behave as ADR-0008 specifies.
- The independent security review found no Critical or High issues. All 13 of its findings are
  fixed, and their proofs of concept run as regression tests.

## 1. Exit criterion

The criteria are from §14 Phase 3. The evidence column names scenarios in
`tests/e2e/src/phase3.e2e.ts` (`mise run e2e:managed`); all 8 pass.

| Criterion                             | Result | Evidence                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install a signed version; runtime ack | Pass   | Scenario a. CLI push; real Docker build; publisher approves in the UI (the dialog shows the digest); install for tenant-a. The runtime activates and acks; the UI shows desired == observed. The guard denies, then allows after the checklist; tenant-b is unaffected                                                                                                                 |
| Atomic activation                     | Pass   | Scenario b. 4,130 SDK, REST and slot requests run across a version swap with 0 failures, and no client sees v1 after v2. Runtime test `managed_lifecycle::activation_is_atomic_for_concurrent_requests`                                                                                                                                                                                |
| Rollback                              | Pass   | Scenario c. A new, higher generation points at the earlier artifact, and feature records survive. Rollback keeps a disabled installation disabled (P3X-12)                                                                                                                                                                                                                             |
| Offline tests                         | Pass   | Scenario d: control-plane outage within the lease, including a runtime restart from its cache. Scenario f: kill switch while offline. Scenario g: runtime outage, where the signed index lets a guardless tenant through and tenant-a fails closed                                                                                                                                     |
| Expiry tests                          | Pass   | Scenario e. With a 60 s lease and management down, the runtime goes `expired`: guards fail closed, slots are empty and health shows `expired`. It recovers on the reissued generation                                                                                                                                                                                                  |
| Invalid signature, replay, tampering  | Pass   | Scenario h: a forged lease extension is refused and last-known-good keeps serving. Runtime suites `managed_sync` and `managed_lifecycle` cover bad signature, untrusted root, certificate window and purpose, wrong environment, replay, conflicting generation, blob and artifact mismatch, partial download, a tampered cache, and an index that disagrees with its snapshot (P3X-4) |

ADR-0008's verification table names a test for every row.

## 2. How to reproduce

```sh
mise run check                                   # TS 2866, Rust 358 (+12 strict twins skipped), protocol-features 67
mise run infra:up
mise run management:test                         # 138
mise run build-worker:image && mise run build-worker:test   # 47 (Docker)
mise run refapp:test && mise run tls:check       # 107, 11
mise run e2e                                     # 43 (Phase 1/2, local mode)
mise run e2e:managed                             # 8 (Phase 3 exit gate, ~3.5 min, Docker)
mise run demo:phase0                             # OK
mise run test:timing                             # strict latency suite, quiet machine only
mise run stack:managed                           # run the whole managed stack by hand
```

## 3. What was built

| Package | Result                                                                                                                                                                                                                                                                                    |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P3-P    | SLH-DSA-SHA2-128s signatures. The Rust crate passes the NIST ACVP vectors, and Rust and Node signatures verify in both directions. Signed envelopes, key certificates and trust roots; all Phase 3 documents in both languages; `adaptive-keytool`; `keys:dev` ([signing.md](signing.md)) |
| P3-M    | Control-plane registry: the §7 data model, roles, hashed scoped credentials, `/api/v1`, S3 blob store, snapshot publisher with generations, reissue, audit and outbox ([management.md](management.md))                                                                                    |
| P3-B    | Build worker: one fresh Docker container per step (no network, read-only, no capabilities, non-root, limits), hostile tests, acceptance fixtures in the sandbox. Guard modules are bit-for-bit reproducible ([build-worker.md](build-worker.md))                                          |
| P3-U    | Management UI for the §6 screens: apps and environments, credentials, integration guide, runtime status, contracts, features with source viewer, diffs and directory upload, builds, digest-bound approval, preview with the production renderer, installations matrix, audit, members    |
| P3-W    | Real signing wired into management and the build worker; canonical protocol types everywhere; one 32 MiB blob cap                                                                                                                                                                         |
| P3-R    | Runtime managed mode: verify, stage, activate atomically, keep last-known-good, persist and re-verify, lease expiry, kill switch, ack, installation-index endpoint ([runtime-sync.md](runtime-sync.md))                                                                                   |
| P3-S    | SDK outage bypass through the signed installation index (opt-in); the `adaptive` CLI ([sdk-cli.md](sdk-cli.md))                                                                                                                                                                           |
| T1      | Timing tests assert mechanisms rather than wall time, and the gate passes under load; latency claims moved to `mise run test:timing` ([testing.md](../testing.md))                                                                                                                        |
| P3-E    | Managed-mode stack and the exit-gate e2e ([managed-stack.md](managed-stack.md), [integration-report.md](integration-report.md))                                                                                                                                                           |
| P3-X/H7 | Independent review: 3 Medium, 7 Low, 3 Info, all fixed ([security-review.md](security-review.md))                                                                                                                                                                                         |

## 4. Measurements

- **Signatures (SLH-DSA-SHA2-128s):**
  - signing about 110 ms in Rust and 180 ms in Node, verifying about 0.1–0.2 ms;
  - 7,856 B signature, 32 B public key.
- **Builds:**
  - compile about 10 s per build in the e2e (5.5–17 s depending on load);
  - validate and test under 0.3 s.
- **Activation:** install to runtime ack took about 21 s in the e2e. That is bounded by the
  runtime's poll interval (default 30 s), not by verification.
- **Integration effort, local to managed mode in the reference app:**
  - 2 code lines (`installationIndexFromEnv`);
  - the app id renamed to the management slug `fieldservice`;
  - 2 env vars (`ADAPTIVE_TRUST_ROOT`, `ADAPTIVE_ENVIRONMENT_ID`);
  - the runtime's managed-mode flags.

  See [integration-report.md](integration-report.md).

## 5. Decisions taken in Phase 3

| Decision                                                                                                               | Recorded in                          |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| One fresh Docker container per build step; worker holds no keys or DB credentials                                      | phase3-plan, build-worker.md         |
| Fuller §6 management UI; CLI push and a browser-read directory upload                                                  | phase3-plan                          |
| Offline root key certifies an online key; SLH-DSA-SHA2-128s via RustCrypto `slh-dsa`; certificates ≤ 400 days          | ADR-0010                             |
| Snapshot lease reissued as a new generation and clamped to the certificate's `notAfter`                                | ADR-0008, management.md              |
| Approved artifacts re-signed under each new certificate, so every served envelope verifies under a current certificate | ADR-0008, ADR-0010                   |
| The runtime refuses an index that disagrees with its snapshot                                                          | ADR-0008                             |
| Local mode (`adaptive.local.json`) stays for development; managed mode is the production path                          | phase3-plan, infra/runtime/README.md |
| Installation-index outage bypass is opt-in (trust root configured)                                                     | ADR-0008, server-sdk README          |
| Members join by invitation, never by an owner-chosen password; sign-ins are throttled                                  | management.md                        |
| Timing policy: gate tests assert mechanisms; latency lives in the strict suite                                         | docs/testing.md                      |

## 6. Open items

| Item                                                                                                                                                                                                              | Next step                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `slh-dsa` is a release candidate without an independent audit (`fips205` is a byte-identical fallback)                                                                                                            | Track 1.0; re-run the ACVP vectors on upgrade                |
| No MFA for owners and publishers (TOTP fits ADR-0010; passkeys would need an ECDSA exception)                                                                                                                     | Before a design-partner pilot                                |
| Docker-socket access is root-equivalent on the build-worker host                                                                                                                                                  | Dedicated VM; evaluate gVisor or rootless Docker             |
| The runtime's start floor uses the wall clock: a backward clock step right after a restart briefly refuses valid requests (fails closed). WSL2 steps up to ~0.5 s. Tests not about the floor move it out of reach | Decide whether to add a small tolerance or a persisted floor |
| A runtime with an ephemeral cache can be rolled back within one lease after a restart, because the replay floor lives in its cache                                                                                | Document for operators, or persist it elsewhere              |
| A 60 s lease can lapse between the scheduler's one-minute ticks                                                                                                                                                   | Fine for production leases; tests use generous waits         |
| Laravel Rust gaps: M1–M10 (API guard, streaming bodies, triggers, test seams) and the `ring` TLS pool                                                                                                             | Upstream issues (drafts on request)                          |
| Allowlisting an action changes the slot contract                                                                                                                                                                  | Phase 4 compatibility work                                   |
| Contract diffs and compatibility runs                                                                                                                                                                             | Phase 4                                                      |
| CI has never run on GitHub                                                                                                                                                                                        | When a remote is created                                     |
