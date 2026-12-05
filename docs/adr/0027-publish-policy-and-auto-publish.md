# ADR-0027: Publish policy and auto-publish

- **Status:** proposed. The change-facts part (E1-a) is implemented and tested; the policy
  evaluator and auto-publish (E1-b) are not written yet. Tentative: the attribution rules for a
  changed page tree, `limits` counted per feature, and the catalog registration path (no route
  yet)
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
audited. No route calls it yet.

**Management adapter.** `change_facts::derive(environment, tenant, artifact, catalog)` resolves
the artifact in the tenant's scope first: the environment's application, not another tenant's draft
build, and either offered to this tenant in the environment or in its installation history.
Otherwise it is not found. It then loads both revisions, derives the facts, validates the document
and returns it with its digest: sha256 of the RFC 8785 canonical JSON, like every object digest.
`change_facts::for_subject` derives a publication request's subject with the catalog its offer
pins. If that catalog is not registered, or comes from another contract than the active one, the
result is a refusal (`catalog_unavailable`, `stale_catalog`), never a guess.

### Policy evaluator (E1-b)

> **Placeholder, E1-b fills this section.** Policy revisions, the rule language, presets,
> floors, caps (including the tenant's other features in `limits`), `publication_decisions` and
> how a decision cites the change-facts digest.

### Auto-publish (E1-b)

> **Placeholder, E1-b fills this section.** The permit path under the environment lock, the
> `policy:<revision-digest>` system actor, rate limits, and the review and deny flows.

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
- `limits` counts one feature's pages and collections. E1-b must add the tenant's other features
  before comparing against caps.
- Until a route registers catalogs, every `for_subject` refuses `catalog_unavailable`, and the
  catalog digests Studio pins today are not checked against a stored catalog. A follow-up must add
  `POST /api/v1/apps/{app}/environments/{env}/catalogs` and have the CLI or relay push the
  catalog with the contract.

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
- Result on 2026-12-05: all pass (see the E1-a report). Policy and auto-publish: not started.
