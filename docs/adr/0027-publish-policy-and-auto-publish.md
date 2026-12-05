# ADR-0027: Publish policy and auto-publish

- **Status:** proposed. Change facts (E1-a), the policy evaluator and auto-publish (E1-b) are
  implemented and tested. Tentative: the attribution rules for a changed page tree; restores
  evaluated with no exception (existing restores now wait under Review everything); facts that
  cannot be derived sending a change to review; rate limit and tenant scope downgrading a permit
  to review rather than denying; the `approve` ability for policy edits
- **Date:** 2026-12-05
- **Spec refs:** adaptive experience plan §6 (E1), §6.2 (vocabulary), §6.3 (worked example and
  change table), §6.5 (safety properties); self-service plan §5.3; ADR-0010, ADR-0020, ADR-0023,
  ADR-0024, ADR-0026

## Context

Today every Studio publication waits for a provider to approve it. The adaptive experience plan
(E1) lets a provider's publish policy permit the changes it is comfortable with, so a tenant's
publish can go live without review. A policy has to decide on what a revision actually does to
the tenant's installation, not on what the plan, the brief or a model says it does: those are
untrusted, and a decision on them could be talked into anything.

`studio_review.rs` already lists plain-language changes for reviewers, but its output is prose for
people, not a stable, versioned input a policy can match rules against and a decision can cite by
digest. Management also had no copy of the capability catalog, only its digest pinned on
conversations, candidates and offers, so it could not say which roles a page surface admits.

## Decision

### Change facts (E1-a)

**A canonical, versioned `change-facts` document** (`protocol/schemas/change-facts.schema.json`,
v1) describes what publishing one built revision changes for one tenant:

- `installed` (null on a first publish) and `candidate`, each by version and manifest digest;
- the digests of the `contract` and `catalog` it was derived with;
- `facts`, sorted by kind, then subject (page, collection, capability or hook), then canonical
  JSON, so equal inputs always give the same document and digest.

**Vocabulary (v1):** `feature.added`, `presentation` (`feature.description`, `page.title`,
`page.navigation`, `page.content` with before/after labels), `page.added`, `page.removed`,
`audience.initial`, `audience.widened`, `audience.narrowed` (each with `roles`, the surface's
`surfaceRoles` and `withinSurface`), `collection.added` (with its access class), `schema.additive`,
`schema.breaking` (with the compatibility issues, the fields lost and the pages showing them),
`records.operations`, `resource.read`, `action.use` (with the contract's description and the pages
using it), `guard.added`, `guard.changed`, `guard.removed`, `limits` (pages and collections after
the change) and `unclassified` (a reason code, a subject, and a page if any). The schema reserves
`automation.added` (E5), `region.replace` (E6) and `schema.retained`; the v1 deriver never emits
them. Semantic checks: exactly one `limits` fact, and one `feature.added` exactly when nothing is
installed.

**Derivation sources.** `eachform_protocol::derive_change_facts(installed, candidate, authority)`
is pure and deterministic. It reads only the two artifacts' manifests, page trees and storage
documents, the environment's active contract and a registered capability catalog derived from that
contract. It refuses a catalog of another contract, a feature mismatch, or a revision whose pages or
storage don't match its manifest.

- **Pages.** `withinSurface` is true when every role is one the catalog's page surface admits
  (`capabilities["pageSurface:<surface>"].roles`, ADR-0023); a page without an audience counts as
  the surface's roles. A new page brings `page.added`, `audience.initial` and, if it has a
  navigation entry, a `page.navigation` presentation fact. Title and navigation changes are
  presentation. A changed page tree is compared by its semantic signature: host reads, action
  uses, transitions, record operations, and record fields it shows or edits. If the signature is
  unchanged, the change is `presentation` (labels, order, filters and sort over the feature's own
  data). If it changed, each difference must be explained by another fact of the same change (a
  newly required resource or action, a changed operation grant, a touched schema field), and those
  facts name the page. Anything else is `unclassified`.
- **Storage.** The protocol's collection compatibility check, the one storage enforces, decides
  `schema.additive` (higher version, no issues) or `schema.breaking` (any issue, a removed
  collection, a lower version). Enum widening is breaking, as storage treats it today.
  `records.operations` is emitted when the operations a revision's pages need on a collection
  change.
- **Manifest.** Newly required resources and actions in the contract give `resource.read` and
  `action.use`. Guard modules (logic file digests) give `guard.*`. Anything not explained by a fact
  is `unclassified`: requirement range changes, slots, components, slot UI, tests, protocol,
  unexplained permission changes, and capabilities the contract doesn't know.

**The unclassified rule.** Every artifact difference the deriver doesn't recognize becomes an
`unclassified` fact. Nothing is dropped. The policy floor sends unclassified facts to review, so
the deriver fails closed: what it doesn't understand, a person looks at.

**Restore is derived like a publish**, from the installed revision to the target, with no
exception for an earlier approval.

**Restore and retention: storage does not keep unknown fields, so a restore across a schema
change is `schema.breaking`.** Evidence:

- A page form's update merges the stored body with the form's values
  (`packages/server-sdk/src/page-submit.ts`, `saveRecord`) and then validates the result against
  the installed revision's collection schema, which is closed (`additionalProperties: false`). A
  record saved under 1.1.0 with `purchaseDate`, edited with the 1.0.0 form, is refused
  (`invalid_record`); it is not stored with the field kept. The test
  `restoring_across_a_schema_change_is_breaking_because_storage_does_not_retain` in `crates/protocol/tests/change_facts.rs`
  reproduces this with the restored schema.
- The collection check reports `version_decreased` for the restore, and management already refuses
  such a rollback (`installation_history::storage_issues`, `tests/studio_rollbacks.rs`).

So v1 emits `schema.breaking` (`version_decreased`, with `fields` and `pages`) and never
`schema.retained`. Retention would need a storage change, which is out of scope.

**Catalog content.** Management now stores capability catalogs (`catalog_snapshots`): one
immutable row per environment and canonical digest, with the contract digest it was derived from
(a composite foreign key to that environment's contract snapshots). `catalogs::register` validates
the document and requires its app, environment and contract to match; it is idempotent and
audited. `POST /api/v1/apps/{app}/environments/{env}/catalogs` calls it, and
`eachform contracts push --catalog <file>` registers the catalog with its contract.

**Management adapter.** `change_facts::derive(environment, tenant, artifact, catalog)` resolves
the artifact in the tenant's scope first: the environment's application, not another tenant's draft
build, and either offered to this tenant in the environment or in its installation history.
Otherwise it is not found. It then loads both revisions, derives the facts, validates the document
and returns it with its digest: sha256 of the RFC 8785 canonical JSON, like every object digest.
`change_facts::for_subject` derives a publication request's subject with the catalog its offer
pins. If that catalog is not registered, or comes from another contract than the active one, the
result is a refusal (`catalog_unavailable`, `stale_catalog`), never a guess.

### Policy evaluator (E1-b)

**A canonical, versioned `publish-policy` document** (`protocol/schemas/publish-policy.schema.json`,
v1, exactly plan §6.3 plus `preview.data`): `preset` (`review-everything`, `recommended`, `open`,
`custom`), `tenants.autoPublish` (`all`, `{only: [...]}` or `{except: [...]}` by external tenant
id), `publishers: host-decides`, at most 100 `rules` (`id`, `when`, `then`), a `default`,
`limits` (`pagesPerTenant`, `collectionsPerTenant`, `autoPublishesPerHour`) and `floors`. A rule's
`when` names one fact kind or a list (`limits` is not matchable) and may narrow it by
`withinSurface`, `surface`, `action`, `resource`, `hook` or `reason`; a semantic check refuses a
matcher on a kind that has no such field and duplicate rule ids.

**Floors cannot be loosened.** The schema fixes `schema.breaking` and `limits.exceeded` to `deny`
and allows only `review` or `deny` for `guard`, `region.replace` and `unclassified`, so a document
that loosens a floor is invalid and never stored. The evaluator applies at least the mandatory
floors anyway.

**Presets** (`crates/protocol/src/publish_policy/presets.rs`): Review everything (no rules,
default review), Recommended (plan §6.3 verbatim, with the per-action rule
`no-review-actions` empty until a provider switches an action on) and Open (no rules, default
permit). All use the mandatory floors, the plan's limits (30 pages, 20 collections, 20 automatic
publications an hour) and live read-only previews.

**`evaluate_policy(policy, facts, inputs)`** in `crates/protocol` is pure and deterministic. For
each fact other than `limits`, the first matching rule (in policy order) gives its outcome, else
the default; a floor can only make it stricter. The decision is the strictest outcome over all
facts (no facts: the default). `limits` adds the tenant's other installed features' pages and
collections (`PolicyInputs`, measured by management) and denies past a cap. Then: a guarded
artifact (a guard module or hook requirement) is raised to the guard floor; a permit becomes a
review when the tenant is outside `tenants.autoPublish` or has reached `autoPublishesPerHour`.
The result lists every fact's outcome, rule and floor, the matched rule ids, and the reasons for
the final outcome in plain language with a supported alternative where the facts allow one
("Make notes optional, or remove it.").

**Storage.** `publish_policy_revisions` are immutable (environment, revision number, digest,
preset, document, author); `environment_publish_policies` points at the current one. The
migration backfills every existing environment with Review everything, new environments are
seeded with it, and an environment without a revision falls back to it, so behavior is unchanged
until a provider opts in. `PUT …/publish-policy` takes the environment lock that decisions take,
so a decision runs wholly under one revision; the same document again creates nothing. Editing a
policy needs the `approve` ability (owners and publishers): whoever may approve each request may
decide which ones need no approval.

**`publication_decisions`** is append-only: environment, tenant, feature, request (null for a
denial, which queues nothing), artifact, kind, binding digest, the policy revision and digest,
the change-facts document and digest (or why there are none), the measured inputs, the
evaluation, the outcome, the rule ids, and who decided: `policy` with `policy:<digest>`, or a
provider user with what they relied on (`evidence`: the policy's decision id, guard evidence,
a refusal reason, or a restore's prior approval).

### Auto-publish (E1-b)

**The decision path.** A Studio publication (`POST /studio/offers/{offer}/publication`, provider
offers and tenant draft builds alike) locks the tenant, then the environment, re-derives the
binding, derives the change facts with `for_subject`, measures the inputs and evaluates the
current revision:

- **permit**: in the same transaction the system actor `policy:<digest>` does exactly what a
  provider approval does: `releases::sign` (refused for a guard-bearing artifact), install exactly
  the bound grants (`installations::put_as`, the same checks and effects as a provider install),
  link the installation revision, queue a new snapshot generation. The request is created
  approved and audited `publication.approved` with the rule ids;
- **review**: the request waits (`awaiting_approval`) with the decision's reasons, shown in Studio
  ("Waiting for your provider's review. …") and in the provider's queue;
- **deny**: `409 policy_denied` with the reasons, alternatives and decision id; no request.

When the binding cannot be derived because records could not follow the storage change, the
facts are still evaluated, and a denial says why in the policy's words.

**Never a guard.** The evaluator floors any guarded change, `releases::sign` refuses a guard for
the policy, and the permit path checks the inputs again before installing.

**Facts unavailable means review.** An offer without a registered catalog (every environment
before this change), a stale catalog or underivable facts give a review with the reason; nothing
unclassifiable is permitted.

**Retries and changes.** A retried publish answers with its permitted or waiting request; an
identical denial (same tenant, artifact, binding, policy and facts) is recorded once. A provider
approval (`…/reviews/{id}/approve`, or the digest-quoting `…/publication-requests/{id}/approve`
the Console uses) locks the environment before the request, re-derives the binding, re-evaluates
the current revision and records a provider decision with it: a change the current policy denies
cannot be approved.

**Restores** (`POST /studio/features/{feature}/rollback`) are evaluated over the facts from the
installed revision to the restored one, with the environment's newest catalog for the active
contract, and no exception: the prior approval is recorded as evidence only. Permitted, the
restore is applied at once; reviewed, it waits and a provider approval re-checks and applies it.

**Status.** "Live" still means the runtime acknowledged the generation, and a guarded revision is
active only once the app's guard rollout reports it (ADR-0021). The publication view carries the
decision (outcome, who decided, rules, reasons, alternatives); the preview predicts it.

**Provider API and CLI.** `GET/PUT …/publish-policy`, `…/publish-policy/revisions`,
`…/publish-policy/presets`, `POST …/publish-policy/simulate` (a draft over the facts and inputs
of the last 50 policy decisions; nothing stored), `GET …/publication-decisions[/{id}]`
(filters: tenant, feature, outcome, rule, decidedBy), `GET …/reviews[/{id}]`,
`POST …/reviews/{id}/approve|refuse`. Another organization gets the same 404 everywhere. The CLI:
`eachform policy show|set|preset|simulate`, `eachform reviews [list]|approve|refuse` (shows what
it decides and confirms; `--yes`; `--digest`/`--binding` pin), `contracts push --catalog`; the
`publication` commands remain as deprecated aliases.

## Alternatives considered

- **Extend `studio_review.rs` output in place.** Its prose is for reviewers. A policy needs stable
  kinds and subjects, and a decision needs a digest. The review keeps working unchanged; E1-b can
  render it from the facts later.
- **Derive from the plan.** Smaller and easier to classify, but the plan is untrusted input. Facts
  come from the built artifact the runtime would actually run.
- **Drop unrecognized differences, or classify them as presentation.** That would make the
  deriver fail open. They are `unclassified`.
- **Emit `schema.retained` on restore, as the plan hoped.** Storage refuses such an update today,
  so the fact would be false.
- **Ship the catalog in each publication request.** That adds a large, unverifiable input to every
  request. Storing it once per digest makes the pinned digests resolvable and checkable against the
  contract.
- **Let a restore of an approved revision skip the policy.** Simpler, and the existing Studio
  restore flows would not change, but plan §6.5 allows no exception: the policy, the catalog or
  the tenant's other features may have changed since. The prior approval is evidence on the
  decision.
- **Deny when the rate limit or tenant scope is exceeded.** Those limit automation, not the
  change: a provider may still approve it, so they downgrade a permit to review.
- **A separate policy-admin ability.** No role needs it yet; `approve` is the ability a policy
  replaces.

## Consequences

- E1-b gets one input to evaluate and one digest to record. Re-deriving with equal inputs gives the
  same digest, which also supports the policy simulation over stored facts.
- Facts are conservative. Some changes a person would call presentational become `unclassified`:
  removing a read or action from an existing page, changing a resource input, changing a page slug,
  slot UI changes. They go to review, never to an automatic permit. The vocabulary can grow by
  version.
- `records.operations` lists the operations a revision's pages need, which includes `read` and
  `list`. The plan's table names list, create and update.
- Audience facts are page-level. Operation-level audiences don't exist in v1 artifacts.
- `limits` counts one feature's pages and collections; the evaluator adds the tenant's other
  installed features (`PolicyInputs`) before comparing against caps.
- Offers without a catalog digest, or with one never registered, are reviewed. Providers register
  the catalog with `contracts push --catalog` and offer with `--catalog-digest`; the Studio relay
  does not push catalogs yet.
- Restores now wait for a provider under Review everything; the existing Studio e2e specs approve
  them by id. A request a restore created is a `rollback` request: the Console's freshness check
  (E1-c1) assumes offer-based requests and shows a waiting restore as stale (E1-c2 follow-up).
- Every decision cites its policy digest and change-facts digest, so the simulation and any later
  audit replay exactly what was decided.

## Verification

- `crates/protocol/tests/change_facts.rs` builds the reference `equipment-management` plan and its
  variants with `eachform plan build` (`protocol/fixtures/change-facts/`). It asserts:
  - the §6.3 worked example exactly (feature, four pages with `withinSurface: true` audiences, two
    navigation entries, the job-anchored collection, its operations, `jobs.list`, limits 4/1);
  - every row of the change table (presentation; `schema.additive`; `action.use` for
    `jobs.addInternalNote` and for `jobs.recordInspection`; `audience.widened` technician with
    `withinSurface: false`; `schema.breaking` for a newly required field);
  - a restore across a schema change, unclassified cases, guards, page removal, determinism and
    refusals.

  Expected documents are conformance fixtures (`protocol/fixtures/valid/change-facts/`), checked
  by the Rust and TS conformance suites.

- `apps/management/tests/change_facts.rs` covers catalog registration, derivation for the tenant a
  draft build was made for, restore targets from history, and not found for another tenant and
  another organization. It also checks that an unregistered catalog is refused.
- `crates/protocol/tests/publish_policy.rs` (13 tests): the worked example's per-fact table, every
  change-table row under Recommended, restore deny, defaults, floors that cannot be loosened,
  guarded artifacts, caps over other features, rate limit, tenant scope, matchers, determinism.
  Valid and invalid `publish-policy` fixtures run in both conformance suites.
- `apps/management/tests/publish_policy.rs`, `publication_decisions.rs`, `studio_rollbacks.rs`:
  revisions and presets; permit (signed by no user, installed, queued, audited as
  `policy:<digest>`, retried once); review; deny with reasons (recorded once); a guard never
  installed by policy; approve and refuse by id; the policy in force at commit (preview predicted
  permit, a scope change sends it to review, a provider approval records the new revision);
  simulation; restores through the policy; cross-organization and cross-tenant 404s.
- `tests/e2e/src/studio-auto-publish.e2e.ts`: under Recommended a presentation change goes live
  with zero provider actions; a `jobs.recordInspection` revision waits and is approved with
  `eachform reviews approve`; required notes are denied with the reason and alternative.
  `installation-compliance.e2e.ts` runs on Open: the guard is still reviewed with evidence.
- Result on 2026-12-05: all pass (see the E1-a and E1-b reports).
