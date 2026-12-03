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

### The index must match its snapshot (H7, 2026-12-03)

Security review P3X-4: the runtime serves the signed installation index to the SDK's outage
bypass, so a signed index that omitted a guarded tenant would let that tenant proceed during an
outage. Before activating a generation the runtime now recomputes the protocol's index of the
snapshot (`installation_index_for`) and refuses the generation (`index_mismatch`, last-known-good
kept) unless the signed index equals it. A signing bug or a compromised online key can no longer
make the index disagree with the snapshot it is served beside.

### Artifact envelopes outlive certificates (H7, 2026-12-03)

Artifact envelopes are verified at the time of use (every sync, every restart) under the online
certificate embedded in them, and online certificates last at most 400 days (ADR-0010). An
artifact approved once would therefore stop verifying when its certificate ended, while
installations still reference it. Invariant: **every artifact envelope the control plane serves
verifies under a currently valid certificate.**

- **Re-signing.** When the online key or its certificate changes, management signs every
  approved artifact that an installation names (current or previous artifact) or a retained
  generation contains again under the current certificate (`artifacts:resign`, scheduled
  hourly). The object digest is unchanged; only the envelope is new. The approval envelope
  stays on the artifact (immutable); each re-signature is an append-only `artifact_signatures`
  row, audited as `artifact.resigned`, and the newest is the one runtimes are served.
- **Runtime.** On each new generation, a cached envelope that no longer verifies, or whose
  certificate ends within 14 days, is fetched again; the newest envelope that verifies (the
  later certificate end) wins, and a soon-ending one keeps serving if nothing newer arrives.
- **Operators** certify a new online key at least 14 days before the old certificate ends (the
  signer warns from then on). Re-signing within the same certificate would not help, so it is
  never done.
- **Rejected alternative:** verifying artifact envelopes at the snapshot's `issuedAt` instead of
  now. It would keep the "verify at use" rule only nominally: an envelope under an expired (and
  possibly leaked) certificate would stay acceptable for as long as snapshots name it.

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
  are open (see the threat model). Online key rotation itself is covered: installed artifacts are
  re-signed under the new certificate (above).

## Verification

| Claim                                                                                                      | Confirmed or refuted by                                                                                                                                                                                                                                                                                                                                                     | Status                 |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| Canonical JSON and `sha256:` digests match byte for byte in Rust and TS                                    | WP-C cross-language fixtures                                                                                                                                                                                                                                                                                                                                                | Phase 0, WP-C          |
| Invalid signature rejected (snapshot, index, artifact)                                                     | `managed_sync::an_invalid_signature_is_refused`; e2e `tests/e2e/src/phase3.e2e.ts` "h: a tampered snapshot…" (lease extended on the wire: refused as `invalid_envelope`, because the signed index no longer names the snapshot's digest; last-known-good kept, ack and UI show it)                                                                                          | confirmed (P3-R, P3-E) |
| Untrusted root, expired or not-yet-valid certificate, wrong key purpose rejected                           | `managed_sync::{an_untrusted_root_is_refused, expired_and_not_yet_valid_certificates_are_refused, a_certificate_without_the_snapshot_purpose_is_refused}`                                                                                                                                                                                                                   | confirmed (P3-R)       |
| Wrong environment rejected                                                                                 | `managed_sync::a_snapshot_for_another_environment_is_refused`                                                                                                                                                                                                                                                                                                               | confirmed (P3-R)       |
| Lower generation is a replay; same generation and digest is a no-op; same generation, other digest refused | `managed_sync::a_lower_generation_is_a_replay_and_the_same_generation_must_be_identical`                                                                                                                                                                                                                                                                                    | confirmed (P3-R)       |
| A snapshot past `notAfter` (also exactly at it) is never activated                                         | `managed_sync::an_expired_snapshot_is_never_activated`                                                                                                                                                                                                                                                                                                                      | confirmed (P3-R)       |
| The index must belong to the snapshot                                                                      | `managed_sync::the_index_must_belong_to_the_snapshot`, `the_installation_index_is_served_signed_and_bound_to_the_active_snapshot`                                                                                                                                                                                                                                           | confirmed (P3-R)       |
| Artifact digest or app mismatch, blob digest or size mismatch keep last-known-good                         | `managed_sync::{an_artifact_whose_envelope_holds_another_digest_is_refused, an_artifact_for_another_app_is_refused, blobs_must_match_their_digest_and_size}`                                                                                                                                                                                                                | confirmed (P3-R)       |
| Partial download or missing artifact keeps last-known-good                                                 | `managed_sync::{a_download_cut_short_keeps_the_last_known_good_generation, a_missing_artifact_keeps_the_last_known_good_generation}`                                                                                                                                                                                                                                        | confirmed (P3-R)       |
| Activation is atomic                                                                                       | `managed_lifecycle::activation_is_atomic_for_concurrent_requests`; e2e `tests/e2e/src/phase3.e2e.ts` "b: atomic activation…" (≈4 000 SDK, REST and slot requests across the swap, 0 failed, each decision's code matches its generation)                                                                                                                                    | confirmed (P3-R, P3-E) |
| Restart restores and re-verifies the cached state; a tampered cache falls back to previous                 | `managed_lifecycle::{a_restart_restores_and_re_verifies_the_cached_state, a_cache_that_fails_verification_entirely_starts_unknown}`                                                                                                                                                                                                                                         | confirmed (P3-R)       |
| Cold start with unknown state fails closed                                                                 | `managed_lifecycle::a_cold_start_without_a_snapshot_fails_closed`                                                                                                                                                                                                                                                                                                           | confirmed (P3-R)       |
| Management outage within lease: guards keep working                                                        | `managed_lifecycle::an_outage_within_the_lease_keeps_serving_and_expiry_fails_closed_until_recovery`, `managed_sync::an_unreachable_control_plane_changes_nothing`; e2e `tests/e2e/src/phase3.e2e.ts` "d: management outage within the lease…" (management web, queue and scheduler stopped; guards, panels and a runtime restart from cache)                               | confirmed (P3-R, P3-E) |
| Expired lease: required guard `unavailable`, slots empty, health and ack `expired`                         | same lifecycle test; e2e `tests/e2e/src/phase3.e2e.ts` "e: expiry…" (60 s test lease, management down past `notAfter`: `unavailable` for both tenants, no panels, health `expired`, the app shows the reference; ack `expired` once management answers; the scheduler's reissue recovers); `managed_lifecycle::the_poll_loop_acks_a_state_change_and_again_after_an_outage` | confirmed (P3-R, P3-E) |
| Rollback is a new generation; records survive code rollback                                                | `managed_sync::rollback_is_a_higher_generation_pointing_at_an_earlier_artifact`; e2e `tests/e2e/src/phase3.e2e.ts` "c: rollback…" (`adaptive rollback`: higher generation, earlier artifact's code, panel text reverts, checklist answers saved under 1.2.0 still there)                                                                                                    | confirmed (P3-R, P3-E) |
| Local kill switch works offline and is reported in `ack`                                                   | `kill_switch::{local_mode_deny_and_disable, an_invalid_file_at_start_denies_everything, managed_mode_applies_the_kill_switch_offline_and_reports_it}`; e2e `tests/e2e/src/phase3.e2e.ts` "f: the local kill switch…" (deny `kill_switch` while management is down; the management UI shows the policy's entry count once it is back)                                        | confirmed (P3-R, P3-E) |
| Acks report state, generations, `lastError` and the kill switch                                            | `managed_sync::a_signed_snapshot_activates_and_is_acknowledged`, `managed_lifecycle::the_poll_loop_activates_acknowledges_and_stops`                                                                                                                                                                                                                                        | confirmed (P3-R)       |
| A signed version installed through the control plane is activated and acknowledged                         | e2e `tests/e2e/src/phase3.e2e.ts` "a: install a signed version…" (CLI push and build in Docker, approval of the exact digest in the UI, install, runtime ack: desired == acknowledged generation in the UI; panel and guard in the app)                                                                                                                                     | confirmed (P3-E)       |
| The signed index must equal the snapshot's index, else the generation is refused (P3X-4)                   | `crates/runtime/tests/review_phase3.rs::an_index_that_omits_a_guarded_tenant_is_refused`                                                                                                                                                                                                                                                                                    | confirmed (H7)         |
| Installed artifacts are re-signed under a new certificate; the runtime renews soon-ending envelopes        | `apps/management/tests/artifact_signatures.rs`; `managed_sync::{a_cached_artifact_envelope_near_its_certificate_end_is_renewed, a_soon_ending_artifact_envelope_still_serves_without_a_newer_one}`                                                                                                                                                                          | confirmed (H7)         |
| Runtime outage: tenants the signed index proves guardless proceed, everyone else fails closed              | `packages/server-sdk/src/installation-index.test.ts`; e2e `tests/e2e/src/phase3.e2e.ts` "g: runtime outage…" (runtime stopped: tenant B completes, tenant A 503, no panel)                                                                                                                                                                                                  | confirmed (P3-S, P3-E) |
