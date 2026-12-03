# Phase 3 plan: registry, builds, approval, signed artifacts and install sync

**Status:** complete; gate report: [phase3/gate-report.md](../phase3/gate-report.md) · **Date:** 2026-12-03 · **Spec:** §3 (Topology), §5.1, §6, §7, §8, §9
(build plane only), §10 (Rollout, outage and rollback), §11, §15 (Management, Publishing), §14
Phase 3 · **Builds on:** `phase2-gate` · **Contracts:** [phase3-shared-contracts.md](phase3-shared-contracts.md)

**Exit gate (§14):** install a signed version, and the runtime acknowledges it. The atomic
activation, rollback, offline and expiry tests pass.

For the reference demo, the vendor manages `installation-compliance` through the control plane
instead of `adaptive.local.json`:

1. An engineer pushes the feature source as a draft, from the CLI or the web UI.
2. The isolated build worker compiles and tests it. A publisher approves the exact artifact
   digest.
3. The publisher installs it for tenant A.
4. The runtime sidecar pulls the signed snapshot, verifies and activates it atomically, and
   acknowledges it. The management UI shows desired and active state.
5. Rollback publishes a new generation. With the control plane down, the runtime keeps working
   within the lease. After expiry, required guards fail closed. The local kill switch works
   offline.

## Decisions for this phase

| Topic               | Decision                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Build isolation     | **Docker container per build** (user, 2026-12-03). Each container is fresh, has no network and a read-only image with the pinned toolchain, runs as non-root, has CPU/memory/pids/time limits, and mounts only the source in and an output dir out. The worker never holds signing keys or DB credentials; it talks to a narrow API                                                              |
| Management UI       | **Fuller UI per spec §6** (user). Screens for apps and environments, credentials, the integration guide, runtime status, contracts (versions, slots, permissions, examples), features, drafts (source and diffs between revisions), builds and diagnostics, preview, releases and approval, installations, and audit. Role and membership management too. Compatibility screens wait for Phase 4 |
| Source intake       | **CLI push and web upload** (user). `adaptive feature push <dir>` and a web upload that sends the same JSON source bundle. The browser reads a picked directory, so the server never unpacks archives. Each push is a new immutable draft revision                                                                                                                                               |
| Signing keys        | **Offline root key plus an online signing key** (user). The root signs short-lived key certificates; the control plane signs with the online key through a `Signer` interface (file keys in dev, KMS/HSM later). Runtimes and SDKs trust only root public keys and accept several for rotation                                                                                                   |
| Signature algorithm | SLH-DSA (FIPS 205) per ADR-0010. P3-P picks the parameter set and the Rust crate after a spike (sign/verify speed and size, Node/OpenSSL interop, crate maturity) and records it in ADR-0010                                                                                                                                                                                                     |
| Lease               | ADR-0008's tentative approach: the control plane **reissues** unchanged content as a new generation before the lease ends. Default lease 24 h, configurable per environment (a short minimum only in test environments)                                                                                                                                                                          |
| Runtime transport   | The runtime **pulls** over HTTP(S) with an environment-scoped bearer credential, hashed at rest. Integrity and authenticity come from SLH-DSA signatures, not the transport. TLS 1.3 + ML-KEM in production per ADR-0010; plain loopback HTTP in dev                                                                                                                                             |
| Local mode          | `adaptive.local.json` stays as **local mode** for development and Tier 1 integration. Managed mode (`--control-plane`) is the new production path. The same verification pipeline backs both                                                                                                                                                                                                     |
| Installation index  | ADR-0008 decision: signed with each generation. The runtime serves it to the SDK, and the SDK caches the newest valid one in memory. An outage bypass applies only when a trust root is configured (opt-in); otherwise the SDK fails closed as before                                                                                                                                            |
| Roles               | Owner, engineer (push drafts, start builds), publisher (approve, install, disable, roll back), viewer. Service credentials: runtime (`runtime:sync`, one environment), build worker (`build:lease`, platform), CLI tokens (user-bound, scoped, expiring). Every route checks org/app/environment ownership                                                                                       |
| AI authoring        | Not in Phase 3 (Phase 5). Manual authoring and import only                                                                                                                                                                                                                                                                                                                                       |
| Contracts           | The CLI or UI registers an immutable contract snapshot per environment and marks one active. Builds and installations check against it. Diffs and compatibility runs are Phase 4                                                                                                                                                                                                                 |
| GitHub              | Still no remote (user: "Not yet")                                                                                                                                                                                                                                                                                                                                                                |

## Work packages

Each package works in its own worktree and stack (ports in its brief) and makes atomic
Conventional Commits. The orchestrator merges with `--no-ff` and a descriptive message.

**Wave 1** (parallel):

| WP   | Owns                                                                        | Delivers                                                                                                                                                                                                                                                                                                                                                                                |
| ---- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P3-P | `protocol/**`, `crates/protocol`, `packages/protocol`, new `crates/keytool` | SLH-DSA spike and choice; signed envelopes, key certificates and trust roots in Rust and TS with shared vectors. Canonical documents: source bundle, artifact descriptor, build report, installation snapshot, installation index, kill-switch policy, runtime ack, sync and build-worker API bodies. `adaptive-keytool` (root/online keys, certify, trust root). ADR-0010 verification |
| P3-M | `apps/management` (Rust side, migrations, tests)                            | Domain model (§7), roles and policies, scoped credentials, `/api/v1` (contracts, drafts, builds, approval, installations, disable/rollback, runtime sync, build-worker lease), S3 blob store, snapshot and index publisher with generations, signing and reissue, audit and outbox. Org-isolation and state-machine tests                                                               |
| P3-B | `crates/build-worker`, `infra/build-worker/**`                              | The build container image (pinned toolchain, offline), Docker isolation wrapper and hostile tests. Static validation, compile, acceptance fixtures in the sandbox, artifact and report output, and a reproducibility check. Then the lease loop against the API                                                                                                                         |

**Wave 2** (after P3-P and P3-M merge):

| WP   | Owns                                                                                  | Delivers                                                                                                                                                                                                                                                                                                        |
| ---- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P3-R | `crates/runtime`, `infra/runtime`                                                     | Managed mode: poll, fetch, verify, stage, atomic activation, last-known-good persistence, ack, lease expiry, kill switch, installation-index endpoint, health states. Tests for invalid signature, wrong environment, replay, partial download, restart, control-plane outage, expiry, kill switch and rollback |
| P3-S | `packages/server-sdk`, `packages/cli`                                                 | SDK: index verification, cache and outage bypass, plus runtime state in diagnostics. CLI: login/token, `contracts push`, `feature push`, `build`/`status`, `install`                                                                                                                                            |
| P3-U | `apps/management/resources/js/**`, Inertia handlers, the management frontend packages | The §6 screens on P3-M's domain, preview with the shared `@adaptive/react` renderer on fixtures (no live data, simulated actions), web upload, and UI tests                                                                                                                                                     |

**Wave 3:**

| WP   | Owns                                      | Delivers                                                                                                                                                                                            |
| ---- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P3-E | `tests/e2e`, compose, reference app, docs | Managed-mode stack (management, worker, runtime, reference app) and the exit-gate e2e: push → build → approve → install → ack → panel and guard; rollback; outage within lease; expiry; kill switch |
| P3-X | review only                               | Independent review: signing and snapshot acceptance, build sandbox escape, management authz (org isolation, scoped credentials, approval bound to the digest), API input. Proof-of-concept tests    |
| H7   | per finding                               | Fixes for P3-X                                                                                                                                                                                      |

## Risks

- **Laravel Rust beta:** P3-M is the first heavy use (scheduler, policies, API auth). If an API is
  missing, P3-M documents it and uses a narrow adapter per spec §3. It never invents an API.
- **Reproducible guard builds:** extism-js output may not be deterministic. Approval binds to the
  exact digest either way. P3-B measures it and records the outcome.
- **SLH-DSA tooling:** Rust crates are young. The spike may pick ML-DSA (ADR-0010's fallback)
  with justification.
