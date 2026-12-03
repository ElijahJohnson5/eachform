# ADR-0008: Versioning, revocation and offline policy

- **Status:** tentative
- **Date:** 2026-12-02
- **Spec refs:** §2, §3 (Artifact synchronization), §5.1, §5.2, §6, §7, §10 (Rollout, outage and
  rollback), §11, §15 (Publishing), §18

## Context

The runtime has to keep executing while the control plane is unreachable (ADR-0003). That
conflicts with revocation: an offline runtime cannot learn that a feature was disabled or that a
release was bad. The spec asks us to state this trade-off openly and to bound it (§10, §18). We
also have to stop an attacker or a stale mirror from replaying an older, valid, signed state, and
a rollback must not need any "accept old snapshot" path.

## Decision

**Artifacts.** Every built feature revision is an **immutable artifact** addressed by the
`sha256:` digest of its canonical bytes (canonicalization chosen in ADR-0005, pending). An
artifact is signed only after an approved build and policy checks. Installations reference a
**digest**, never a mutable version label. Drafts can change. Published artifacts never do (§5.1).

**Snapshots.** The desired state of an environment is a canonical, signed **installation
snapshot**. It contains the environment binding, a **generation** number, issue and expiry times,
the protocol version, and for each installation the tenant, feature, artifact digest, grants and
whether its guard is required. The generation strictly increases per environment.

**Runtime acceptance rules.** The runtime activates a snapshot only if all of these hold:

1. The signature verifies under a trusted key id, and the environment binding matches its own.
2. `generation` is greater than the active generation. A lower generation is rejected as a replay.
   The same generation with the same digest is a no-op.
3. The protocol version is supported, and every referenced artifact has been downloaded and has
   passed digest and signature checks.
4. Activation is atomic: all of the snapshot or none of it. On any failure, last-known-good stays
   active and the error is reported in the next `ack`.

The runtime keeps the active and previous artifacts locally and persists the last acknowledged
state across restarts. Each request is pinned to one generation (§5.2).

**Rollback** means the control plane publishes a **new, higher generation** that points to an
earlier compatible artifact. The runtime has no "accept older snapshot" path. Rolling back code
does not roll back feature data (§5.4). We never promise to undo past business actions (§10).

**Lease (offline window).** Each snapshot carries `notAfter = issuedAt + lease`. The lease
defaults to **24 hours** and is configurable per environment. To keep an unchanged environment
alive, the control plane reissues the same content as a new generation before the lease ends
(tentative choice; see alternatives). Within the lease the runtime keeps executing last-known-good
with no control-plane contact. After `notAfter`:

- **Required guards** return `unavailable` and the host denies (fail closed).
- Non-required guards return `unavailable`, and the host applies the hook's failure policy.
- Slots render nothing. The runtime reports a diagnostic and health shows `expired`.
- Feature data is kept. Whether storage reads stay allowed after expiry is still open.

A cold start with no valid snapshot counts as **unknown state**, not as "no features" (§4.3).

**Local kill switch.** The host operator can set a host-local policy that the runtime reads
without the control plane. The policy persists across restarts and is reported in `ack`:

- `deny` a hook or a feature's guard. Always allowed, because it is the safe direction.
- `disable` a non-required feature: its UI is hidden and its guards are removed.
- Disabling a **required** guard changes vendor policy. It needs an explicit override flag, is
  logged as a privileged, audited operation, and never happens as an automatic fallback (§10).

### Runtime outage and tenants without guards (decided 2026-12-02)

When the runtime is unreachable, the host cannot tell "no guard installed" from "registry
unavailable", so every guarded operation fails closed, including for tenants with no features
(Phase 1 behaviour). Phase 3 adds a **signed installation index** that the control plane publishes
with each snapshot generation. It is environment-bound, expires, is signed with SLH-DSA
(ADR-0010), and lists which tenants have guards on which hooks. The server SDK caches the newest
valid index. During a runtime outage, a tenant the index proves has no guard for the hook proceeds.
Every other case fails closed: guards present, the index missing, expired, unverifiable or older
than the runtime's last known generation. The index lists hook names, never feature logic or
tenant data beyond external tenant ids.

## Alternatives considered

- **Separate signed lease document** (`{environment, generation, snapshotDigest, notAfter}`)
  instead of reissuing generations. Avoids generation churn and keeps generation numbers meaning
  "desired state changed". It costs a second signed object type and more verification code. This
  is the main alternative and may replace the reissue approach after Phase 3.
- **No expiry: run last-known-good forever.** Best availability. Revocation is unbounded and a
  stolen or forgotten runtime keeps running old code indefinitely. Rejected.
- **Online check per request.** Gives instant revocation, but it adds a synchronous control-plane
  dependency (rejected in ADR-0003).
- **Rollback by re-accepting an older snapshot.** Makes replay protection impossible to state
  simply. Rejected.
- **Mutable version labels such as `latest`.** Makes approval-to-digest binding and audit
  ambiguous. Rejected.

## Consequences

- **Accepted residual risk:** a runtime that is offline can keep running a revoked feature for up
  to the lease period. The local kill switch is the mitigation. The lease length is a
  per-environment policy and the spec's 24 hours is a proposal (§18).
- After a long control-plane outage (longer than the lease), required guards in every affected
  environment deny. That is a real availability cost and vendors must know about it in advance.
- Expiry depends on the runtime host's clock. We trust the host operator's clock and allow a
  small skew. Clock tampering by the host operator is out of scope, because that operator already
  controls the host.
- Signing keys need rotation with overlapping trust and a way to distribute the trust root. Both
  are open (see the threat model).

## Verification

| Claim                                                                                | Confirmed or refuted by          | Status        |
| ------------------------------------------------------------------------------------ | -------------------------------- | ------------- |
| Canonical JSON and `sha256:` digests match byte for byte in Rust and TS              | WP-C cross-language fixtures     | Phase 0, WP-C |
| Invalid signature, wrong environment, lower generation (replay) rejected             | Phase 3 runtime sync tests       | planned       |
| Partial download or missing artifact keeps last-known-good; activation is atomic     | Phase 3 runtime sync tests       | planned       |
| Restart restores last acknowledged state; cold start with unknown state fails closed | Phase 3 restart tests            | planned       |
| Management outage within lease: guards keep working                                  | Phase 3 outage e2e (`tests/e2e`) | planned       |
| Expired lease: required guard denies, UI hidden, diagnostics emitted                 | Phase 3 expiry e2e               | planned       |
| Rollback is a new generation; records survive code rollback                          | Phase 3 rollback e2e             | planned       |
| Local kill switch works offline and is reported in `ack`                             | Phase 3 kill-switch e2e          | planned       |
