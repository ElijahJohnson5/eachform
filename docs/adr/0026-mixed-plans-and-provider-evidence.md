# ADR-0026: One plan for pages and guards; provider evidence gates guard approval

- **Status:** accepted (reference slice: Installation Compliance on FieldOps, one hook, two
  thresholds). Tentative: the evidence trust model (the build worker that runs the author's cases
  also runs the provider's), the suite format (acceptance fixtures, guard cases only), the lease
  limit of 2944 KiB, and the guard rollout report as an operator call rather than a signed
  statement from the app
- **Date:** 2026-12-04
- **Spec refs:** spec §4.3 (guards in the mutation transaction), §6 (Preview, Approval);
  self-service plan §9 (M5 validation suite); ADR-0017, ADR-0020, ADR-0021, ADR-0022 (owner
  decisions 1 and 2), ADR-0024

## Context

ADR-0022 compiled a guard from plan data but kept one recipe per plan: a plan with guards was
compiled, a plan with pages passed through declared, and both together were refused
(`plan.guard.mixed`). The owner then decided (ADR-0022, "Owner decisions"):

1. One plan may carry pages and guards. One approved revision binds both outputs under one
   artifact digest, and Studio shows the guard as active only after the coordinated rollout
   (ADR-0021) has completed for that revision.
2. `plan build` does not require guard test cases. Before release approval, provider-owned
   behavioural tests must pass against the exact artifact. The author's `--acceptance` cases do
   not count, and Studio explains which evidence is missing.

The reference demo is Installation Compliance: an outstanding-inspections page, a checklist
workflow that records the app's own checklist (`jobs.recordInspection`), and the $5,000
completion guard.

## Decision

1. **Mixed bundle.** `plan build` of a plan with guards and pages (or collections) writes the
   guard template as before, plus what the page lowering produces, unchanged: the template
   carries `pages` (each tree pinned by path and digest), the declared `requires` and
   permissions, and `storage: "storage.json"`. The page trees and the storage document are files
   of the bundle. `plan.guard.mixed` is removed. Plans with only guards or only pages write
   exactly what they wrote before, so their digests are unchanged (tested).
2. **Build worker.** `Template::parse` accepts `pages`. Each `ui.path` must be
   `pages/<name>.json` and present in the bundle. Page files get the same checks as a
   declarative bundle and are canonicalized into the artifact. Recipe selection is unchanged
   (`logic` present means compiled), so the artifact's single manifest pins the pages, the
   storage document and the compiled module together.
3. **Provider suites.** A provider records a behavioural suite per (application, feature, hook)
   with `eachform suite push <suite.json> --app --feature`, which needs the Approve ability.
   - A suite is an acceptance fixture document with 1 to 100 guard cases of one hook and no UI
     cases, at most 64 KiB of canonical JSON.
   - Suites are append-only revisions (`guard_suites`); the digest is the sha256 of the
     canonical JSON. Pushing the current document again returns the current revision.
   - A suite never comes from the feature's source, so the author cannot write or change it.
4. **Evidence is a build output.** The build lease carries the current suite of each hook
   (`build-lease.suites`, at most 4). After its own test stage, the worker runs each suite whose
   hook the artifact guards, on the compiled module, and reports `build-report.evidence`.
   - Evidence never fails a build. Drafts build and preview without it.
   - A suite whose digest does not match its fixtures, that does not parse, or that has UI cases
     yields an entry with no tests plus the warning `evidence.suite_invalid`.
   - On completion, management stores one `guard_evidence` row and one canonical evidence
     document for each entry that names a known suite revision of a guarded hook. The document
     ties together the artifact, manifest, contract, suite revision and digest, the build and
     its report.
   - Evidence passes only when the reported case names equal the suite's case names in order
     and every case passed. A case that was not run is a failure: `<name> (not run)`.
5. **One approval gate.** `releases::approve` checks the artifact's evidence before it signs. The
   Console approval, `release approve`, `publication approve` and Studio publication all reach
   this one function. For every hook the artifact guards, the gate needs evidence that:
   - exists: a suite exists and this artifact's build ran it (`evidence_missing`);
   - was recorded for this artifact (`evidence_wrong_artifact`, when `--evidence` quotes
     another artifact's evidence);
   - ran the current suite revision, against the environment's active contract
     (`evidence_stale`);
   - passed (`evidence_failed`, which lists the failed cases).

   Each refusal is a 409 `{code, message, details}` that names the next step. `--evidence
   <digest>` lets the publisher name the evidence they reviewed. Without it, the artifact's
   recorded evidence for the current suite is used.
   - The check runs after the "already approved" early return, so approved revisions are
     grandfathered: restores and re-approvals never re-evaluate them.
   - Artifacts without guards are not gated.
   - Studio's publication view and the provider's request list carry
     `evidence {state, code, reason}` while a request waits, so the tenant sees that the
     provider's tests have not passed yet.

6. **Rebuilds follow the suite.** A build request for a draft and contract that already
   succeeded reuses that build only if its artifact ran the current suite of every hook it
   guards. Otherwise the same source is built again. A new suite revision therefore needs only
   `build start` again, not a source change.
7. **Active means enforced.** For an artifact with guards, the publication state is `active`
   only when the runtime carries the revision and the app has reported, for every guarded hook,
   that its rollout is `open` at that generation or later with exactly this artifact in the
   enforced set. The report is `POST …/environments/{env}/guard-rollouts`
   (`eachform guard-rollout report`, Install ability, append-only `guard_rollouts`).
   - Until then the state is `deploying`, with the reason.
   - A `blocked` or `suspended` report gives the new state `blocked`, with the app's message and
     a next step for the tenant.
   - Revisions without guards keep the ADR-0020 rule.

## Alternatives considered

- **The author's acceptance cases as evidence**: the author writes them, together with the rule
  they test. Refused by the owner decision.
- **Re-running suites on an existing artifact** (an evidence job without a build): this needs a
  second sandboxed runner and lifecycle. Rebuilding the same source gives a fresh artifact with
  the same review path, and the worker already runs untrusted modules in its container.
- **Gating at each entry point** (Console, CLI, Studio): this risks drifting apart. One function
  behind all of them is easier to keep right.
- **Inferring rollout completion from the runtime's attestation**: management does not see the
  app's enforcement row. The app owns activation (ADR-0021), so the app or its operator reports
  it.

## Consequences

- A provider must push a suite before any guard-bearing artifact can be approved. Existing guard
  flows (Phase 3, M3 slices 4 and 5) now push the reference suite first.
- Evidence is as trustworthy as the build worker. The worker already decides what the author's
  tests say and produces the module, so trusting it for the provider's tests adds no new party.
  A compromised worker could forge both.
- The lease grows by up to four suites. The pre-parse limit is now 2944 KiB.
- The rollout report is an authenticated provider call, not a signed statement from the app.
  Studio's "active" is as accurate as the operator's reporting. The reference e2e reports after
  every operator step.
- The Console does not list evidence yet. It shows the gate's refusal on approval, and the
  `evidence show` CLI lists the evidence.

## Verification

`docs/phase0/m5-pre-installation-compliance.md` records the commands and results:

- mixed plan checks and digests: `packages/cli/src/plan/mixed-plans.test.ts`;
- the worker's pinned pages and provider suites: `crates/build-worker/src/{template,evidence}.rs`
  and `crates/build-worker/tests/evidence.rs`, Docker;
- suites, evidence, the approval gate, rebuilds and Studio's explanation:
  `apps/management/tests/guard_evidence.rs`;
- rollout-aware publication status: `apps/management/tests/studio_publications.rs`;
- the CLI: `packages/cli/src/evidence-commands.test.ts`;
- the managed suite: `tests/e2e/src/installation-compliance.e2e.ts`.
