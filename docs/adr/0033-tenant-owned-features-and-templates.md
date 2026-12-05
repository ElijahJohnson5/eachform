# ADR-0033: Tenant-owned features from blank, and templates

- **Status:** proposed
- **Date:** 2026-12-05
- **Spec refs:** experience plan §8.1 (`docs/plans/adaptive-experience-plan.md`); ADR-0020,
  ADR-0023, ADR-0024, ADR-0025, ADR-0027, ADR-0028, ADR-0029

Numbering: 0029 is E3-a's, and plan §18 reserves 0030–0032 for E4, E6 and E7, so this is 0033.

## Context

Studio refines features the organization already runs (ADR-0023, ADR-0025). The experience plan
§8.1 asks for two more ways to start: a tenant admin creates a feature of the organization's own
from nothing, and starts from a provider template. The user decided on 2026-12-04: install a
template, then refine it, with no forks in v1.

What we had: `features.owner_tenant_id` and `owner_environment_id` have existed since M1, with a
trigger that makes a feature's slug and owner immutable (`feature_owner_immutable`). A Studio
conversation always had an installed base (`base_artifact_id` and the digests), a candidate
always named the base it was built against, and a publication was "on base" when the installed
artifact was that base. The authoring engine (`@eachform/authoring`) resolves a provider base
through the host's committed plans by manifest digest. An empty plan does not check
(`plan.empty`), so the engine cannot start from nothing. E3-a added `blankPlan(id, pins)`, which
also does not check on its own.

The host owns identity: the tenant comes only from the host's trusted context through the relay,
never from the browser.

## Decision

**A new feature is the tenant's from its first turn.** `POST /api/v1/studio/conversations`
`{ start: "blank", name?, catalogDigest, contractDigest }` allocates a feature with
`owner_tenant_id` and `owner_environment_id` taken from the principal (the relay's trusted
context). Its slug is `studio-tenant-<uuid7, 32 hex>`: collision-resistant, never chosen by the
browser, and immutable (the M1 trigger).
The new `features.display_name` holds the editable name. It is checked by a CHECK constraint: a
name exists exactly for tenant-made, non-fixture features, and is 1–80 characters, trimmed. It
defaults to "New feature". `POST /api/v1/studio/features/{feature}/name` renames it and audits
`studio.feature.renamed`. Only the name changes: builds, records and the installation keep the
slug. `{ feature }` together with `start`, or a `name` without `start`, is refused as
`invalid_start`.

**Lineage without a base.** A conversation's `base_*` columns are nullable, and a CHECK requires
them to be null together. A conversation with no base is valid only for a tenant-made feature
that was never installed. Starting a conversation on such a feature again continues from nothing.
A candidate's `base_artifact_id` is nullable too. A build of a draft with no base is valid while
the feature has no installation. A publication binding with no base is "on base" only while
nothing is installed. The first publish creates the installation through the publish policy
(ADR-0027: `feature.added`, `page.added` and `collection.added` are permitted under Recommended,
and reviewed under Review everything). From then on, the feature is refined on the existing
Studio-published lineage (ADR-0025). A blank conversation becomes stale once the feature is
installed ("start a new conversation from the published version").

**Scope in the database and the API.** `eachform_tenant_feature_scope()` triggers on
conversations, candidates, build runs, artifacts and installations keep each row in the owning
tenant's scope. The provider guard (`eachform_provider_feature_guard()`) is rewritten with nested
per-table checks. Every Studio lookup of a feature goes through `studio_features::in_scope`, which
returns the provider's features or the principal tenant's own, and anything else is the same
`not_found` as a feature that does not exist. That covers starting a conversation, renaming, restoring and the
features list.

**Templates are offers.** For a provider feature the tenant does not run, `GET features` adds
`template: { description, pages, slots, collections }` from its newest offer. "Use this template"
is the existing offer → publication path (ADR-0020), decided by the publish policy. Once
installed, the feature is refined on today's path, keeps the provider's identity, and its records
persist. There is no fork and no "duplicate as my own". Each feature in the list carries
`origin`: `tenant`, `template` (a provider feature the tenant installed from Studio) or
`provider`.

**The control plane supplies the base plan and preview fixtures.** An offer may carry the feature
plan it was built from (`plan`, at most 64 KiB). It is checked against the catalog and the active
contract, must match the revision's feature id and version, and is stored as a blob
(`studio_offers.plan_digest`). A conversation's view includes `fixtures`: the base's or the newest
provider offer's fixtures, or, for a new feature, the provider's sample people and page context
with no records. For a provider base without lineage, the conversation's base includes the
offered plan, so a host does not need every plan committed.

**Studio.** Studio Home's prompt picker ends with "Something new" (asking what the feature should
do and, optionally, what it is called). A "Start something new" sheet below the customizations
moves to it. "Start from a template" lists templates, each with its description, what it adds,
and "Use this template". Rows say "Made by your team" or "From a FieldOps template". An
unpublished own feature is a Draft. The Editor names the feature, can rename an own feature, and
shows an empty sheet before the first draft (a blank plan is never previewed). Statuses do not
promise a "live version that keeps running" when nothing is live. Under Review everything, Studio
says "Waiting for FieldOps review. Your team gets it once FieldOps approves it." The Console lists
tenants' own features as "Made by <tenant>", and a tenant's feature only in its owner's
environment.

**Update (E3-b, 2026-12-05):** the engine in `@eachform/authoring` now starts new features from
`blankPlan` and takes provider plans and fixtures as optional inputs (ADR-0029, E3-b section). The
shim below and its test are deleted; hosts need nothing extra to offer "Something new". The
paragraphs below record the interim design.

**Engine: a tentative host shim until E3-b.** `packages/authoring` is not changed here. The
reference app wraps the engine (`withNewFeatures`, `studio-new-features.ts`):

- each conversation gets an engine with the supplied fixtures and offered plan, falling back to
  the committed ones;
- a blank conversation's first turn runs the engine's own turn loop on E3-a's `blankPlan`;
- later turns and the build see the valid draft as if it were the installed base;
- the view is corrected afterwards: nothing installed, and every page, collection and permission
  is added.

The shim copies two helpers the package does not export (`outcomeBody`, the text part of
`turnView`).

E3-b should make the engine itself do all of this:

- accept `start: "blank"` with brief base kind `new` on `blankPlan`;
- skip the installed check, but refuse as stale once the feature is installed;
- show `installed: null` and compute changes against the empty plan;
- prepare a candidate with a null base digest;
- make `plans` and `fixtures` optional, using `conversation.fixtures` and a provider `base.plan`,
  verified by lowering it to the base's manifest digest.

Then the shim is deleted.

## Alternatives considered

- **Fork a template into a new tenant-owned feature.** Rejected for v1 by the user (2026-12-04):
  it needs new lineage code, the data does not carry over, and the provider loses sight of the
  connection. "Duplicate as my own" can follow when a tenant needs two independent copies.
- **A browser-chosen slug or owner.** Rejected: the host owns identity. The browser can only
  name the feature.
- **A placeholder base artifact for new features**, so that nothing is nullable. Rejected: it
  would be a fake installation every check would have to recognize. Nullable columns, CHECK
  constraints and the scope triggers say what is true.
- **Changing `packages/authoring` in this work package.** Deferred to E3-b, which owns the engine.
  The shim is the narrowest change that ships the experience now, and it is clearly marked
  tentative.
- **Requiring a name to start.** Rejected: it adds a step before the first draft. The default is
  "New feature", and renaming is one click in the Editor.

## Consequences

- A tenant can own features. Every new query over features has to go through `in_scope` (or the
  Console's `console_features`), and the triggers catch rows written outside the scope.
- The CLI cannot attach a plan to an offer yet (`eachform studio offer --plan`). Offers made with
  the CLI rely on plans the host has committed, as before.
- Until E3-b, a host must use the shim (or its own equivalent) to offer "Something new". Hosts
  that don't pass `authoringBlank` show no new-feature entry points.
- Templates add no new lineage. A tenant has one copy of each template.

## Verification

- `apps/management/tests/studio_blank.rs`:
  - publishing under Open (`feature.added`);
  - Review everything approved by id;
  - tenant B gets 404 everywhere;
  - adversarial database checks of the triggers and constraints;
  - rename, slug and start validation.
- `apps/management/tests/studio_templates.rs`: template listing and use under review; offer plan
  validation, and the plan supplied to the conversation.
- `apps/management/tests/ui_tenant_features.rs`: the Console.
- `packages/server-sdk/src/studio-authoring-blank.test.ts`: the relay.
- `packages/studio/src/home.test.tsx` and `status.test.ts`: Home, the Editor, renaming and
  wording.
- `apps/reference-field-service/src/server/studio-new-features.test.ts`: the shim, on the
  scripted Loaner tools feature.
- `tests/e2e/src/studio-blank-feature.e2e.ts`, on the managed stack:
  - a new feature drafted and previewed, live under Recommended with no provider action, and
    renamed;
  - a second one waits under Review everything and is approved by id;
  - tenant B sees none of it;
  - a template is used (reviewed), then refined and published.
