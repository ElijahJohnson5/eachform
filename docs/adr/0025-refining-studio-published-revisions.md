# ADR-0025: Refining a revision published from Studio

- **Status:** accepted (reference slice: scripted adapter, declarative page plans, one control
  plane); tentative for re-resolving and re-lowering the lineage on every read, and for the
  refusal wording
- **Date:** 2026-12-04
- **Spec refs:** self-service plan §5.4 (authoring pipeline), §6 (Studio UX: refine, publish,
  restore); ADR-0010, ADR-0017, ADR-0020, ADR-0023, ADR-0024

## Context

ADR-0024 takes a saved Studio draft through a tenant-scoped build, review, provider approval and
activation, but its gap was that the published revision could not itself be refined. The host's
authoring engine knows a conversation's base only by matching the installed manifest digest to
one of the host's committed provider plans; a revision built from a Studio draft has no such plan,
so a new conversation on it was `base_unknown`. The plan it was built from exists only in the
control plane (`studio_conversation_drafts`), which never compiles plans (ADR-0017), and the host
must not trust a plan just because the control plane, or the browser, hands it over.

## Decision

**The installed artifact selects the base, nothing else.** When a conversation starts, the control
plane resolves the tenant's enabled installation (environment, tenant and feature from the Studio
session) and follows its artifact's lineage: `artifacts.scope_tenant_id` is the session's tenant →
the artifact's build run → the draft build of that run (`studio_candidates.build_run_id`, unique)
→ the saved draft (`studio_conversation_drafts` at the candidate's conversation and draft
version). A newer draft of that conversation, a pending publication request, another conversation
or anything the browser sends never selects the base. A provider artifact (no scope) keeps the
existing path: the engine matches its manifest digest to the host's own plans.

**What the control plane checks (it cannot lower).** The candidate is the tenant's, of this
feature, and was offered (`ready`); its manifest digest is the installed artifact's manifest
digest; the saved draft's plan and manifest digests are the candidate's; the canonical digest of
the stored plan is the recorded plan digest; the plan is a schema-valid `feature-plan` of the
feature; and its pins are the catalog and contract the conversation is starting with. A failure
refuses the start (409): `base_missing` (no candidate or no saved plan), `base_mismatch` (any digest
or shape disagreement) or `base_pins_changed`. A started conversation records the lineage
(`studio_conversations.base_candidate_id`, `base_plan_digest`; new forward-only migration) and every
later read, turn save and build request re-resolves it from the artifact and requires it to be the
recorded one; a read that fails returns the base with `plan: null` and the refusal as `problem`, and
the turn or build is refused.

**What the host engine checks (it re-lowers).** The conversation's `base` now carries
`origin` (`provider`, or `studio_draft` with the conversation, draft version, plan digest and
manifest digest of the lineage), `installedAt`, `plan` and `problem`. For a Studio-published base the
engine (`authoring/base.ts`) refuses unless: the plan's canonical digest is the origin's plan digest;
its pins are the engine's catalog and contract and the conversation's; `checkPlan` passes it as a
plan of the conversation's feature; and `lowerPlan` here produces the installed artifact's manifest
digest, which must also be the origin's. Only then is it the base of the brief, of the change list and
of the installed preview. Checked lowerings are cached per plan digest (the catalog is fixed per
engine). The browser view never contains the plan.

**Staleness names the change.** The installation of the feature now is reported with its version,
origin and cause (`published`, `restored`, `provider_restored`, `provider_installed`; from the newest
installation revision and its publication request). Every stale-base refusal names the base and the
change: in the engine (turn, build) and in the control plane (turn save, build request, publication
request and preview), for example "… changed after this draft was written from revision 1.1.0 (your
Studio draft 2): revision 1.2.0 (your Studio draft 1) was published." A publish or a restore while a
conversation is open therefore makes its next turn, build or request stale; nothing is rebased.

**What the admin sees.** The conversation names its base ("Refining Equipment management 1.1.0
(your Studio draft 2), installed Dec 5, 2026."); the publishing section labels the running revision
and the earlier revisions that came from Studio drafts, so the restore list says which draft each
one was.

## Consequences

- Repeated authoring works on one feature: draft → build → approval → refine the installed
  revision → build → approval → restore any approved earlier revision → refine again. The digest
  chain stays checkable at each step: the next draft's binding `origin.base` is the installed Studio
  artifact, and a new conversation's `base.origin.planDigest` is that artifact's draft plan.
- The binding document (ADR-0020/0024) is unchanged: `origin.base` already pins the base artifact,
  and the lineage is a function of it. Existing bindings keep their digests.
- Conversations started before this slice on a Studio-published base have no recorded lineage; they
  stay as they were (`base_unknown` in the engine). Start a new conversation.
- A catalog or contract change after a Studio revision was published makes it unrefinable until the
  provider publishes a revision of the current catalog or the tenant restores one; Studio does not
  rebase it (out of scope).
- The control plane re-resolves the lineage on every conversation read (a few indexed lookups and one
  canonical digest of a plan ≤ 64 KiB). If that becomes costly, the recorded lineage could be trusted
  between installation changes.

## Alternatives considered

- **The host keeps the plans it built.** Rejected: hosts would need storage per integration, and a
  restore in another host instance would find nothing; the control plane already keeps the drafts,
  scoped per tenant.
- **Trust the control plane's plan without re-lowering.** Rejected: the host engine is the only
  place that lowers plans; comparing its lowering with the installed manifest digest is what proves
  the plan is the one that was built.
- **Select the plan by the conversation's latest draft or the last request.** Rejected: a newer draft
  or a pending or refused request is not what runs; only the installed artifact is.
- **Rebase a draft onto a newer installation automatically.** Rejected (out of scope): a change the
  admin did not review would be published; the conversation is made stale with the reason instead.

## Verification

- Management: `tests/studio_refine.rs` (3 tests: refine, second publish, restore and re-refine from
  the restored lineage; missing, mismatched and differently pinned lineage refused, also after start;
  a publish and a restore while conversations are open make the build, the turn and the request
  stale with the change named).
- SDK `studio-authoring-base.test.ts`, CLI `base.test.ts`, refapp `studio-base-text.test.ts`.
- End to end: `tests/e2e/src/studio-refine.e2e.ts` on the managed stack, own control database.
  Results: `docs/phase0/m4-slice3-studio-refine.md`.
