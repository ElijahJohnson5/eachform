# ADR-0003: Local data plane as a customer-adjacent Rust runtime sidecar

- **Status:** tentative
- **Date:** 2026-12-02
- **Spec refs:** §2, §3 (Topology), §5.3, §5.4, §7, §8, §10, §18

## Context

Features run inside the host's critical paths. A completion guard sits inside the host's
"complete job" transaction. If that path called our hosted control plane synchronously, our
outage, latency or compromise would become the vendor's outage. The spec (§2) requires a **local
data plane**: no synchronous call to the hosted control plane for normal execution, signed and
locally cached artifacts, an artifact pinned per operation, and explicit revocation semantics.

Untrusted feature code (ADR-0006) also has to run in a sandbox with hard limits. The host cannot
be asked to install Rust or a WASM toolchain into its own process (§2: "no Rust installation in
the host app"). The host SDK is TypeScript and Node-first (§3).

## Decision

1. **One reusable Rust runtime binary** (`crates/runtime`) runs as a **Docker sidecar on a private
   network next to the host backend**. It has no public endpoint (§3). It is framework-independent.
2. The runtime does three jobs: evaluate guards in the sandbox, resolve slots to validated UI
   trees, and serve tenant-scoped feature storage (§5.4). Its private API is `resolve-slot`,
   `evaluate-guard`, `read-records`, `write-record` and `health` (§8).
3. **Only the host backend talks to the runtime.** The browser talks only to a same-origin host
   route. The host SDK resolves tenant and actor from the host session and passes them as a
   trusted context envelope. The runtime authenticates the host caller on every request: private
   network plus short-lived signed requests, or mTLS. The mechanism is chosen per deployment and
   is still open (see below).
4. **No synchronous control-plane dependency.** The runtime **pulls** signed installation snapshots
   and content-addressed artifacts from the control plane (`GET /runtime/snapshots/latest`,
   `GET /runtime/artifacts/{digest}`). It verifies them, stages them, activates them atomically
   and acknowledges them (`POST /runtime/ack`). If any step fails it keeps last-known-good. These
   are all background tasks, never on the request path. Versioning and expiry are in ADR-0008.
5. The runtime **persists** its verified artifact cache, its active and previous snapshot, and its
   last acknowledged state, so it can restart while the control plane is unreachable. If the
   installation state is unknown on a cold start, the runtime does **not** treat that as "no
   features installed" (§4.3, §10).
6. Feature storage uses a **separate database or schema with its own restricted credentials**,
   apart from the control plane's (§3, §7). Locally this is `adaptive_runtime` on the compose
   Postgres (port 54320). Feature storage never shares a database role with the host's own data.
7. Each request pins **one installation generation** from start to finish (§5.2).

## Alternatives considered

- **Hosted execution in our cloud.** Simplest for us. It adds a synchronous dependency and a
  network hop to every guarded operation, and customer data leaves the customer's network. It
  could come back later as optional managed execution (§14).
- **In-process WASM in the Node host via an npm package.** No sidecar to deploy. But sandbox
  limits and termination become harder to enforce and review, crashes can take down the host
  process, and every host language needs its own embedding. May be revisited after WP-B measures
  IPC overhead.
- **Lambda/edge functions per feature.** Needs network, cloud accounts and cold starts. It does
  not fit the private-network and offline requirements.
- **Runtime calling back into host resources during a guard.** Rejected. Guards are pure and the
  host builds the input snapshot before evaluation (§4.3, ADR-0006).

## Consequences

- The vendor deploys and operates one more container plus its database. That adds friction for
  the Tier 0 to Tier 3 integration budgets (§4.4). `adaptive dev` has to make starting a local
  runtime trivial.
- Every guard call has an IPC hop. The 100 ms total guard budget includes it (§5.3). The host
  SDK enforces a network timeout and the runtime enforces its own deadline.
- Revocation is not instant while the runtime is offline. ADR-0008 bounds the lag and the threat
  model lists it as an accepted residual risk.
- Runtime credentials (for pulling snapshots, for the runtime database and for host-to-runtime
  auth) become high-value assets. They are separate from author and CI credentials (§8).

## Verification

| Claim                                                                              | Confirmed or refuted by                                             | Status        |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------- |
| Sandbox can enforce limits in a Rust host; IPC + eval fits p95 < 25 ms             | WP-B sandbox matrix and benchmark (`docs/phase0/sandbox.md`)        | Phase 0, WP-B |
| Host SDK → runtime private API works end to end with trusted context               | Phase 1 integration WP (slot, resource, guard in the reference app) | planned       |
| Host-caller authentication rejects unauthenticated, replayed or wrong-env requests | Phase 2 private-runtime-API auth tests                              | planned       |
| Guarded operations continue with management offline; restart keeps last-known-good | Phase 3 outage and restart tests (`tests/e2e`)                      | planned       |
| No silent empty registry on cold start with unknown state                          | Phase 3 cold-start test                                             | planned       |

**Open:** the authentication mechanism between host and runtime (signed requests or mTLS), who
operates the runtime database in a customer deployment, and backup/restore ownership. These must
be decided before a design-partner pilot.
