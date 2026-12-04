# ADR-0020: Studio preview, exact publication requests and compatible rollback

- **Status:** accepted (reference slice: Equipment Management, FieldOps); Console review page and
  catalog digest pins tentative
- **Date:** 2026-12-04
- **Spec refs:** self-service plan §5.1 (Studio), §5.3 (publication), §6 (state machine), §7
  (rollback), §9 (M3); ADR-0010, ADR-0017

## Context

M1 gave Studio a delegated identity: the host relay exchanges its own session for a one-time,
tenant-scoped Studio session (`studio:exchange`). M3 slices 1 and 2 publish declarative features
through the managed path (plan build → push → build → approve by digest → install with signed
record-operation grants). What was missing is the tenant side: a FieldOps tenant admin should see
what a revision does before anyone installs it, ask for it for their own organization only, and
undo it, while the provider keeps the decision on exactly what is signed and installed, and
nothing a tenant reviewed can silently change between the request and the approval.

## Decision

1. **Offers.** A provider engineer (Ability `StartBuilds`) offers a succeeded build of a
   provider-owned feature to the environment's Studio tenants
   (`POST …/environments/{env}/studio-offers`, `eachform studio offer`), with pinned synthetic
   preview fixtures (`fixtures: 1`, page context, resource outputs checked against the active
   contract's schemas, records checked against the revision's collection schemas, 1 to 8 sample
   users). The fixtures are a content-addressed blob; a newer build of the same version
   supersedes the older offer. The feature keeps its slug and storage identity across revisions,
   so records persist through publish and rollback.
2. **Preview is a tested artifact on synthetic data.** The Studio preview package
   (`GET /api/v1/studio/offers/{id}/preview`) carries the built page trees, storage, fixtures,
   a structured review and the diff against the tenant's active revision. The host renders it
   with the production page renderer (`EachformPage` with a `client` prop) over
   `createPreviewPageClient`, which answers from an in-memory copy of the fixtures and never
   calls `fetch`; writes change only that copy. Page audience and "another organization" are
   shown as blocked examples. The review says "final access is decided by FieldOps on every
   request" wherever metadata cannot decide access (host page rule, roles, access classes).
3. **A request is bound.** The preview package carries a canonical **binding** document and its
   digest: environment, tenant (external id), feature, version, offer, build run, artifact
   digest, manifest digest, source digest, build report digest, contract digest, catalog digest
   (if given), fixtures digest, proposed grants (permissions the manifest requests, collections
   the storage declares, record operations the pages use), and the base (installed artifact and
   desired state). `POST /api/v1/studio/offers/{id}/publication {bindingDigest}` re-derives it
   for the session's own tenant and refuses `stale_revision` unless the digests are equal; one
   open request per tenant and feature (a new one supersedes the old).
4. **Approval is exact.** A provider publisher (`Approve` + `Install`) approves with the request
   id, the artifact digest and the binding digest (`…/publication-requests/{id}/approve`,
   `eachform publication approve`). The control plane re-derives the binding from current state;
   any difference marks the request `stale` and refuses `stale_approval`, naming the changed
   members. Otherwise it signs the artifact (as `release approve`) and installs it for that
   tenant with exactly the bound grants, one decision, a new snapshot generation, the history row
   linked to the request. Refusal takes a reason the tenant sees.
5. **Studio state is observed, not assumed.** `awaiting_approval → deploying → active`, plus
   `refused`, `stale`, `failed`, `replaced`. Active only when the installation's observed
   artifact is the bound one and the runtime acknowledged a generation carried after the
   decision; failed when a runtime of the environment reports an error after it. Each failure
   state carries a next step.
6. **Rollback is a new managed deployment.** Every installation change appends an
   `installation_revisions` row (baseline backfilled by the migration). A tenant admin restores a
   revision from that history (`POST /api/v1/studio/features/{slug}/rollback {target, expected}`):
   no new provider approval (it was approved for this tenant before; still approved and
   contract-compatible required), grants restored as far as the target still requests them,
   desired state kept, new generation, audit as `installation.rolled_back`. Refused with
   `rollback_incompatible` when the target's storage is not a compatible successor of **every**
   storage the tenant has run (`eachform_protocol::check_storage_compatibility`, ADR-0016):
   records may have been written under any of them. No migration engine.
7. **Scope.** Every Studio lookup is filtered by the session's environment and tenant first;
   another tenant's ids are not found. The relay forwards only the named operations, with exact
   digest-only JSON bodies, response caps and a check that each answer is for the asked id and
   the host's own tenant; 409 refusals pass through with code and product-language message.

## Alternatives considered

- **Tenant-owned drafts as the published unit.** M1 drafts are tenant fixtures with no build
  path; publishing them would need tenant-scoped builds and signing decisions per tenant. Offers
  of provider builds keep one signing decision per artifact and one feature identity.
- **Approving by artifact digest only.** The artifact does not carry the grants, the base or the
  tenant; a publisher could approve something other than what the tenant reviewed.
- **Live preview against the tenant's runtime.** Would read real records and run real
  resolvers; synthetic fixtures make isolation provable.
- **Rollback by the provider's existing `installations rollback`.** It restores one previous
  artifact without a storage check against the whole history; Studio rollback needs both.

## Consequences

- Providers maintain a preview fixture file per offered feature (checked on offer).
- The binding is wide on purpose: unrelated provider changes (disable, new contract) make open
  requests stale; tenants re-request.
- `failed` is environment-wide (any runtime error after the decision), not per installation.
- Catalog: plans are built against `fieldservice.catalog.json`, but the offer's catalog digest is
  optional and unchecked; effective host roles are not in the catalog.

## Verification

- `apps/management/tests/studio_publications.rs`, `studio_rollbacks.rs`: request/approve,
  binding mismatch, stale approval (base changed), refusal reason, deploying → active after a
  runtime ack, failed after a runtime error, compatible rollback as a new generation,
  incompatible rollback refused with no new generation, cross-tenant 404s.
- `packages/server-sdk/src/studio-publishing.test.ts`, `packages/react-sdk/src/preview-pages.test.tsx`,
  `packages/cli/src/publication-commands.test.ts`,
  `apps/reference-field-service/src/ui/studio-review-text.test.ts`.
- `tests/e2e/src/studio-publish.e2e.ts` (managed stack): see `docs/phase0/m3-slice3-studio-publish.md`.
