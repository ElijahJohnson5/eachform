# ADR-0017: Declarative bundles through the build worker, and record-operation grants in signed snapshots

- **Status:** accepted for features without logic (verified by the M3 slice 1 managed e2e);
  tentative for the web UI (Decision 5), for draft previews of declarative bundles and for
  features that mix plans and guards (Consequences)
- **Date:** 2026-12-04
- **Spec refs:** spec §5.3 (feature storage), §7 (UI protocol), §10 (snapshots); ADR-0008
  (versioning and offline policy), ADR-0015 (plans and pages, Decision 7), ADR-0016 (access
  classes, Decisions 3 and 8); `docs/phase0/m3-slice1-managed-equipment.md`

## Context

ADR-0015 lowers a feature plan into an ordinary bundle with `eachform plan build`, and the local
runtime loads that bundle. The managed path (Phase 3) only knew source bundles with a manifest
_template_ (`feature.json`) that the build worker compiles. Two gaps kept a Level 2 feature
(pages and a feature-owned collection, no logic) out of managed mode:

1. No way to publish the plan's bundle: the worker required `feature.json` and rebuilt the
   manifest, so the manifest a reviewer saw from `plan build` was not the one approved.
2. Managed snapshots carried no `collectionOperations` (ADR-0016 Decision 8), so every page over
   an access-class collection was withheld.

The control plane must not compile plans (its job is review, approval, signing and
distribution), guest input stays untrusted, and pre-change snapshots must keep their meaning.

## Decision

1. **A declarative source bundle carries the built manifest.** A source bundle has exactly one
   of `feature.json` (a template the worker builds) and `manifest.json` (a built
   `feature-manifest`, as `eachform plan build` writes it). Protocol stage `semantic`: one of
   them, not both. The CLI packs `manifest.json` and `pages/<name>.json` byte for byte.
2. **The build worker validates a declarative bundle and passes its manifest through.**
   `crates/build-worker/src/declared.rs`: the manifest must decode, name the bundle's feature,
   have no `logic`, and the bundle must hold exactly the files it pins (plus `.md`), no `hooks/`.
   `validate` canonicalizes the JSON and runs the runtime's own `verify_feature_bundle`, which
   checks every pinned digest, so a changed page fails. Nothing is compiled, no container runs,
   `reproducible` is `null`, and the report carries `manifest.declarative` (info) naming the
   manifest digest. The artifact descriptor's `manifest.digest` is therefore the digest
   `plan build` printed: reviewed = approved = installed = activated, by construction and checked
   by the e2e test. Plans are still lowered only on the engineer's machine.
3. **Snapshots grant record operations per installation.** `SnapshotInstallation` gains optional
   `collectionOperations: {collection: [read|list|create|update]}` (same shape and meaning as
   `eachform.local.json`). Semantic rules: keys among the installation's `collections`, lists
   sorted and unique. **Absent grants none**, and it is omitted when empty, so a snapshot signed
   before the member existed (or an installation without operations) has the same bytes,
   content digest and meaning as before. `installation-request` and `installation-state` gain
   the same optional member.
4. **The managed runtime enforces them like local mode.** `accept.rs` passes
   `SnapshotInstallation::granted_operations()` where it passed an empty map; ADR-0016's
   `operation_granted` then applies unchanged (collection grant plus operation for an
   access-class collection; withheld pages answer the uniform not-found). Signature, environment,
   generation and lease checks are untouched, and host authorization (access classes, roles,
   tenant from the session) still decides every record operation.
5. **The publisher sets them explicitly.** Management stores `installations.collection_operations`
   (jsonb, forward-only migration, default `{}`). `PUT …/installations/{tenant}/{feature}` is
   explicit: absent grants none; keys must be granted collections (422), unknown or repeated
   operations fail the request schema (422). The CLI's `install --operations
   <collection>=<op>[,<op>]` sets them. A later install or a rollback keeps only operations on
   collections still granted. The web install form does not show them yet and keeps the current
   ones within the collections it grants (tentative).
6. **No guard infrastructure is required for such a feature.** A declarative bundle has no
   logic, so the signed installation index lists no hook for its tenants, the runtime needs no
   kill-switch file and the host needs no installation index (outage bypass); none was configured
   in the e2e run.

## Alternatives considered

- **Compile plans in the control plane or the build worker.** Rejected: it adds a second
  lowering implementation (or ships the plan compiler into the worker), and the reviewed manifest
  would again be one the server produced, not the one the engineer built and ran locally.
- **Rebuild the manifest from `manifest.json` treated as a template.** Rejected: the template
  path rewrites file references and digests, so the digest chain would break whenever the
  template rules change.
- **Operations implied by the collection grant.** Rejected: a grant of a collection would
  silently allow writes, and pre-change snapshots would change meaning. ADR-0016 already chose
  explicit operations for local mode.
- **A required `collectionOperations` (possibly empty).** Rejected: it would change the bytes
  and digest of every existing snapshot and break replay of old generations.

## Consequences

- Level 2 features go through the managed path with the same review/approve/install steps and
  roles as compiled features; no new endpoint or role.
- The build worker trusts nothing in a declarative bundle beyond what verification proves; a
  bundle with logic or with unpinned files is refused, so mixing plans and guards in one bundle is
  not possible yet (tentative: a plan with guards would need the template path or a new rule).
- The management draft page shows a declarative bundle's `manifest.json`; the draft preview
  (`draft_previews.rs`) still reads only `feature.json` (tentative, a follow-up).
- Withdrawal is `disable` (the installation leaves the next generation); the records stay in
  the host's feature storage and read back on re-enable. There is no uninstall yet.
- Management does not check that a collection with operations has an access class in the
  manifest; the runtime ignores operations on collections without `access` (ADR-0016).

## Verification

- `crates/protocol` and `packages/protocol` fixtures: valid and invalid snapshots, requests,
  states and source bundles (`protocol/fixtures/`), shared by Rust and TS.
- `crates/build-worker/tests/pipeline.rs::a_declarative_bundle_passes_through_with_its_manifest_digest`
  (Docker): manifest digest preserved, no containers, a tampered page refused.
- `crates/runtime/tests/managed_pages.rs::snapshot_operation_grants_are_enforced_like_local_mode`:
  a pre-change snapshot (no member) withholds every page; grants serve exactly the pages whose
  operations are granted; narrowing withholds again.
- `apps/management/tests/releases_and_installations.rs::collection_operations_are_granted_explicitly_and_signed_into_the_snapshot`.
- `tests/e2e/src/equipment-managed.e2e.ts` (`mise run e2e:managed`): Equipment Management built
  from its plan, published through the CLI, the digest chain, the browser flows, missing read and
  write grants, cross-tenant refusal, and withdrawal with records retained, on a stack with no
  kill-switch file and no installation index. Results: `docs/phase0/m3-slice1-managed-equipment.md`.
