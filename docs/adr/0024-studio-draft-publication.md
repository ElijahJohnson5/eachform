# ADR-0024: Publishing a Studio draft through a tenant-scoped build

- **Status:** accepted (reference slice: scripted adapter, declarative page plans, one control
  plane); tentative for the lazy settling of builds on read, the per-conversation build limit and
  the gap below (a chat-published revision cannot be refined again)
- **Date:** 2026-12-04
- **Spec refs:** self-service plan §5.4 (authoring pipeline), §6 (Studio UX: review, publish,
  observe, restore); ADR-0010, ADR-0015, ADR-0017, ADR-0020, ADR-0023

## Context

ADR-0023 lets a tenant admin write a checked draft with Studio, but a draft could not leave the
conversation. M4 slice 2 must take the exact saved draft through the same path a provider
revision takes (build, review, provider approval, activation, rollback) without letting a tenant
change what other tenants run, without compiling plans in the control plane, and without letting
a Studio session approve or install anything.

## Decision

**Where each step runs.**

- The host's authoring engine (`@eachform/cli/authoring`, in the host process) prepares the build
  input: `prepareCandidate` refuses unless the conversation's latest draft is the one asked for,
  the installation is still the conversation's base, and the engine's catalog and contract digests
  equal the conversation's pins. It re-runs the plan checker on the stored draft, checks that it
  lowers to the same plan and manifest digests that were previewed (`draft_changed` otherwise),
  and packs the lowered bundle as a `source-bundle` (`plan/lowered-bundle.ts`), byte for byte what
  `eachform plan build` + `feature push` produce.
- The relay (`POST authoring/conversations/{id}/candidates {draftVersion}`) takes a fresh
  single-use Studio session and sends the pinned input; the browser names only the draft version.
- The control plane (`POST /api/v1/studio/conversations/{id}/candidates`) repeats every check
  under row locks: conversation in scope (uniform 404 first), latest draft and its plan and
  manifest digests (`stale_draft`), enabled installation at the base (`stale_base`), active
  contract (`stale_contract`) and catalog pins (`stale_catalog`). It accepts only a declarative
  bundle of the conversation's feature (no `feature.json`, no `hooks/`, no logic) whose
  manifest's canonical digest is the draft's (`invalid_candidate`). It queues a build run with its
  own source (`build_runs.source_digest`) and the requesting tenant as scope; it compiles nothing.
- The build worker builds it with the Declared recipe, as any provider build: the manifest passes
  through, so the artifact's manifest digest is the plan builder's.

**Tenant-scoped lineage.** The candidate keeps the provider feature's identity (same feature,
same collections, so records persist), but its build run, artifact (`artifacts.scope_tenant_id`)
and offer (`studio_offers.tenant_id`, `candidate_id`) are scoped to the tenant. The provider
`studio offer` path refuses a scoped build (not found), never supersedes a scoped offer, and the
Console install grid hides scoped artifacts; `install` refuses a scoped artifact for another
tenant with the ordinary "No artifact of this feature has that digest." Database triggers enforce
the same: an artifact carries its build's scope, and a scoped artifact is offered, installed and
requested only for its tenant. A scoped offer is visible only to its tenant (features, preview,
request: others get the uniform 404).

**Settling.** The candidate (`studio_candidates`: building → ready | failed) settles once, when a
conversation is read after its build finished: a succeeded build whose artifact is in scope and
carries the draft's manifest digest, and that accepts the feature's synthetic preview fixtures
against the run's contract snapshot, becomes a scoped offer (ready). Otherwise it fails with a
code and a reason in product language: `build_failed` (the report's first error),
`build_unavailable` (expired or cancelled), `fixtures_rejected`, `manifest_mismatch`. One live
build per draft version (partial unique index); a duplicate request returns it (200), a failed
one may be requested again; at most 10 per conversation (`candidate_limit`).

**Review binding.** A scoped offer's binding (ADR-0020) gains three members: `origin` (kind
`studio_draft`, conversation, draft version, plan digest, plan-manifest digest, base artifact:
fixed), `draft` (the conversation's latest draft version and plan digest now) and `policy`
(whether the tenant may use Studio now). The preview is refused with a reason, and a request is
refused before the digest comparison, when the conversation moved to another draft
(`stale_draft`), the installation is not the enabled base (`stale_base`) or Studio is off for the
tenant (`studio_disabled`). An approval re-derives the binding: a refined draft, a changed
installation or a policy change since the request makes it stale, naming `draft`, `base` or
`policy`; a failed re-check now names `build`, `contract` or `storage` instead of `checks`.

**Provider-only approval, unchanged state machine.** Approval and installation stay
`eachform publication list/approve/refuse` (the list gains an ORIGIN column). Studio shows the
ADR-0020 states (awaiting approval, deploying, active once the runtime observes it, replaced,
refused, stale, failed) next to the draft, the installed revision keeps running while the request
waits, and restore reuses the Studio rollback path (storage compatibility refuses a restore past a
newer layout).

## Consequences

- The digest chain is checkable end to end: plan digest → lowered manifest digest → artifact
  manifest digest → binding (`artifact`, `manifest`, `origin.plan`, `origin.planManifest`) →
  approval → snapshot → runtime cache (managed e2e).
- The control plane trusts the host engine's lowering only as far as the digests it can check:
  the bundle's manifest digest must equal the one saved with the draft; the build worker and the
  fixture check validate the rest. A dishonest host could only build for its own tenants, which it
  already serves.
- **Gap (closed by [ADR-0025](0025-refining-studio-published-revisions.md)):** the engine knows
  bases only by the manifest digests of committed provider plans, so a revision published from chat
  cannot itself be refined (`base_unknown`). A fix is for the control plane to return the
  candidate's plan with the conversation base and the engine to verify its lowering digest.
- Settling on read means a build's outcome is recorded when someone looks; a scheduled settle can
  replace it without a schema change.

## Alternatives considered

- **Compile plans in the control plane.** Rejected: plan compilation stays out of the control
  plane (ADR-0017); the build worker remains the only place untrusted input is built.
- **A tenant-owned feature per draft.** Rejected: records, collections and grants are per feature;
  a fork would orphan the tenant's data and the provider's lineage.
- **Let Studio approve its own draft.** Rejected: the host provider stays the only approver and
  installer; a Studio session is refused by every provider route (401).
