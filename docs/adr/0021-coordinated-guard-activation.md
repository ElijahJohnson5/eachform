# ADR-0021: Coordinated activation, suspension and rollback of a mandatory guard across runtime instances

- **Status:** accepted (reference slice: Installation Compliance on `job.beforeComplete`, two
  runtime instances, FieldOps); fleet routing, readiness age and lease margins tentative
- **Date:** 2026-12-04
- **Spec refs:** self-service plan §9 (M3: "mandatory guard activation for the first supported
  hook", "suspension and stale-instance refusal"), spec §4.3 (guards in the mutation
  transaction), §6 (managed mode); ADR-0006, ADR-0008, ADR-0010, ADR-0020

## Context

A guard is enforced per runtime instance: each instance pulls signed snapshots and swaps its
generation atomically, but two instances of one environment swap at different moments, a held or
partitioned instance keeps serving the generation it has for the whole lease, and a restarted
instance comes back from its cache. Phase 3 made one instance correct; it said nothing about a
host that sends completions to several. For a guard the host treats as **mandatory** (a
completion must never commit unless the approved rules ran), three gaps remained:

1. a completion evaluated under the old rules could commit after the operator moved to new ones;
2. nothing proved, before reopening, that **every** instance serves the new rules;
3. there was no host-side emergency stop that works with management down and blocks rather than
   bypasses (the kill switch is per instance and needs every policy file written).

Management must stay off the synchronous path, and nothing may weaken the existing rules: the host
owns identity, authorization and commits; guards are deny-only; untrusted code gets no clock.

The rule itself also changed with this slice (approved): a commercial job always needs a complete
checklist and 3 verified photos; supervisor approval only above 500,000 cents.

## Decision

1. **Attestations (runtime).** A runtime instance seals small JSON statements about itself with
   an **attestation key** derived from the runtime key's secret (HKDF-SHA256, salt `eachform/v1`,
   info `eachform/v1/attestation`). A token is
   `v1.<base64url(canonical JSON)>.<hex HMAC-SHA256(key, "eachform-attestation-v1\n" ‖ JSON)>`.
   Symmetric only (ADR-0010); the key differs from the request secret and the response key.
   Shared vectors: `protocol/fixtures/attestation/vectors.json` (Rust and TS).
   - **Identity**: `instance` (the id persisted in the cache directory; `local` in local mode)
     and `boot` (random per process start).
   - **Guard set**: `sha256:` of the canonical, sorted array of `{feature, artifact}` of the
     guards the instance runs for a tenant and hook after the kill switch's effective disables,
     `artifact` being the artifact descriptor digest the publisher approved (local mode: the
     manifest digest).
   - **Evaluation receipt** (header `x-eachform-guard-attestation` on every evaluated
     `POST /v1/evaluate-guard` answer): identity, app, environment, tenant, hook, generation,
     guard set, lease end, `issuedAt` (ms), the request body's sha256, trace id and outcome.
   - **Readiness** (`POST /v1/guard-readiness {tenant, hook, challenge}`, signed): identity,
     generation, guard set and its members, lease end, whether the kill switch denies the hook,
     and the host's challenge. Only an active generation within its lease attests; otherwise
     `503 snapshot_expired` / `state_unknown`.
2. **Guard fleet (server SDK).** `guardFleet` (or `guardFleetFromEnv()`,
   `EACHFORM_GUARD_FLEET="a=url,b=url"`, one key for all members) names the instances.
   `evaluateGuard(…, { member })` evaluates on one member, never uses the installation-index
   outage bypass, and returns the member's `receipt` with an allowed decision.
   `attestGuardReadiness`, `openGuardAttestation`, the pure checks `checkReadiness` /
   `checkReceipt` and `GuardFenceError` (a `GuardUnavailableError`, kind `enforcement_fenced`,
   503, with the host's own user text) are exported; secrets stay in SDK-private state.
3. **Host-local enforcement state (FieldOps).** Table `guard_enforcement` per organization and
   hook: state `open | staging | blocked | suspended`, the active guard set and its generation
   floor, a staged candidate (guard set, guards, generation), the **explicit fleet**, and a
   message. `guard_readiness` keeps each member's latest readiness token;
   `guard_completion_receipts` one row per fleet-authorized completion keyed by the receipt's
   digest; `guard_enforcement_events` the rollout audit. Organizations without a row (levels 1–3,
   or no mandatory guard) keep the plain guard call.
4. **The completion barrier.** Inside the completion transaction, with the job row locked:
   read the row (no lock); not `open` → refuse before evaluating; evaluate on the job's member
   (fixed per job: sha256(job id) mod fleet size, no failover); then lock the row `FOR SHARE` and
   refuse unless state, floor and guard set are exactly what was admitted and the receipt
   verifies and proves: this app, environment, tenant and hook; this request digest and trace id;
   `allowed`; the active guard set; generation ≥ floor; the `instance` and `boot` the member
   attested readiness with (a restart since is refused until it re-attests); `issuedAt` within
   30 s; lease not over; never used before. The receipt row is inserted in the same transaction.
   Rollout steps lock the row `FOR UPDATE`, so a cutover either waits for an in-flight completion
   or makes it refuse at commit. REST, the page's server action and batch share this path.
5. **Rollout (operator CLI `guard-rollout`).** `stage --generation n --guard feature=artifact`
   (n above the floor; refuses completions), `attest` (fresh challenge per member; records
   answers that prove the candidate), `activate` (every fleet member's recorded readiness,
   MAC-verified again, must prove the candidate guard set at ≥ n, be at most `--max-age-s`
   (120 s) old, have ≥ `--min-lease-s` (60 s) of lease and no kill switch deny; else the
   organization is `blocked` with the reasons), `suspend --reason` (database only: works with
   management and the runtimes down; reopening needs a new stage and activation),
   `status`, `check-receipt`. Rollback = stage the previous revision's guard set at a higher
   generation, publish the rollback, attest, activate.

### Amendment (E7-d, 2026-12-05): hosts report their own rollouts

Management learnt a host's rollout state only from `eachform guard-rollout report` (an operator
with a CLI token), so the Console and Studio's "active" (ADR-0026) were as current as someone's
typing. The host is the authority on its own enforcement row and already holds one
environment-scoped management credential, its Studio broker. So:

- A Studio broker issued with the opt-in scope `guard-rollouts:report` (a Console checkbox;
  existing brokers have only `studio:exchange`) may `POST
  /api/v1/apps/{app}/environments/{env}/guard-rollouts`. Only for its own app and environment:
  any other is the same 404 as a missing one; a broker without the scope, a runtime or a
  build-worker credential is 403, a revoked or expired one 401. The tenant must be mapped there.
- A host report must carry a `reportId` (16–128 of `[A-Za-z0-9._:-]`), unique per environment
  (`guard_rollouts (environment_id, report_id)`): the same report again (a retry, a replayed
  request) answers 200 with the earlier row and records nothing; the same id with another body is 409. The row has `reported_by` null and `credential_id` the broker (a CHECK keeps them
  exclusive); the audit event's actor is the credential; views say `reportedBy: host | operator`.
- `@eachform/server` exports `guardRolloutReporter` / `guardRolloutReporterFromEnv`
  (`EACHFORM_STUDIO_URL`, `EACHFORM_STUDIO_BROKER_TOKEN`, `EACHFORM_APP`, `EACHFORM_ENVIRONMENT`).
  The host calls it after it commits a step; it never throws and retries with the same id.

Why this keeps the invariants above: reports are advisory to management (what the Console and
Studio show), never an input to enforcement; the completion barrier, fence and emergency stop are
the host's database rows, unchanged, and work with management down. A report can only describe
the broker's own environment, so a leaked broker can at worst misstate that environment's
displayed state, which it could already disturb through Studio sessions; the scope is opt-in. It
fails closed: no scope, wrong environment or an unmapped tenant records nothing.

Gap: replay of the same report is a no-op, but a broker holder can still send an older, different
step with a fresh id (generations do not order reports: a suspension carries the active, lower
generation). The latest report wins the display until the host reports again. Wiring the
reference app's rollout steps to the reporter is outside E7-d (requested); until then its rollouts
are reported by the operator.

## Alternatives considered

- **Evaluate on every instance per completion.** A strict barrier without readiness state, but it
  multiplies latency inside the 100 ms budget and makes any one instance a single point of
  failure for every completion. Readiness once per rollout plus per-completion receipts gives
  the same guarantee for each committed completion.
- **Hold the enforcement row lock during the evaluation.** Simpler (the cutover just waits), but
  a slow or hung runtime would stall rollouts and the emergency stop behind a network call.
- **Management coordinates the cutover.** Puts the control plane on the synchronous path and
  makes suspension depend on it; both against the requirements.
- **Signatures (SLH-DSA/ML-DSA) on receipts.** Unnecessary: only the runtime and the host hold
  the runtime key, and a MAC is microseconds where SLH-DSA signing is milliseconds per guard.
- **Bind receipts to the snapshot digest instead of a guard set.** Any unrelated publish (another
  tenant) changes the snapshot and would fence completions for nothing; the guard set changes
  only when the rules this hook runs for this tenant change.
- **Fail over to another member.** Rejected for the reference slice: a member the rollout did not
  prove ready must not decide; per-job routing keeps retries deterministic.

## Consequences

- A stale, held, unavailable or restarted instance can delay a rollout (visibly `blocked`) or
  refuse its share of completions; it can never let a completion commit under rules the host
  did not activate. Operators must re-run `attest` after restarting an instance.
- The fleet is part of host configuration and state; adding an instance means staging again.
- Wall clocks matter in two places, both host-side and generous: receipt age (30 s) and readiness
  age at activation (120 s). The runtime's lease end is its own clock.
- The emergency stop is a database write; lifting it is a normal rollout. The per-instance kill
  switch stays the runtime-side brake and shows in readiness.
- The installation-index outage bypass never applies to a fleet-enforced hook.

## Verification

- Shared vectors: `cargo nextest run -p eachform-protocol` (`attestation::tests`),
  `packages/server-sdk/src/attestation.test.ts`.
- Runtime: `crates/runtime/tests/guard_attestation.rs` (readiness, expiry, restart boot, kill
  switch deny/disable, receipts bound to the request).
- SDK: `packages/server-sdk/src/guard-fleet.test.ts`; host reports
  `packages/server-sdk/src/guard-fleet-report.test.ts` and
  `apps/management/tests/guard_rollout_hosts.rs` (scope, own environment only, replay, 409,
  revoked broker).
- Host: `apps/reference-field-service/src/server/eachform/guard-enforcement.db.test.ts`
  (receipts, restart, stale guard set and generation, replay, organizations without enforcement,
  the in-flight cutover with a latch) and `guard-rollout.db.test.ts`.
- Managed e2e: `tests/e2e/src/guard-rollout.e2e.ts` (two real runtimes; see
  `docs/phase0/m3-slice4-guard-rollout.md` for the run).
- Tentative: per-job routing, the 30 s / 120 s / 60 s defaults, and the guard still being
  hand-written TypeScript compiled through the verified Wasm build rather than emitted from a
  plan (an M3 exit gap).
