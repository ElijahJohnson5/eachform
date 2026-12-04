# ADR-0016: Feature-owned record collections on pages, through host access classes

- **Status:** accepted for local mode; tentative for managed mode (Decision 8), for the catalog
  `storage` section beyond version 2, and for list pagination (Decision 5)
- **Date:** 2026-12-03
- **Spec refs:** spec §5.3 (feature storage), §7 (UI protocol); ADR-0012 (record authorization
  and collection grants), ADR-0015 (catalog, plans and pages);
  `docs/eachform-self-service-implementation-plan.md` (M2 slice 4)

## Context

After ADR-0015 a page feature could only display host resources. Features that keep their own
data (a list of things about a job, edited by users) need to list, read, create and update their
own records on pages, while the host keeps identity, authorization and commits. ADR-0012 already
authorizes record reads in slots through a host rule per collection; pages add queries over many
records, creation with an anchor the browser must not choose, and navigation between record
pages. A feature must get these with no host code of its own.

## Decision

1. **Access classes are the host's one-time policy, per page surface.** A surface registers
   `recordContext` (the context property that names a record) and `accessClasses`:
   `{description, anchor: {entity, context?}, operations, roles?, authorize}`. A feature
   collection opts in with `access: {class, anchor}` in its `feature-storage` (the anchor field
   must be a required string property). The SDK decides every record operation with
   `roles` (when given) and then `authorize({host, tenantId, feature, collection, operation,
   anchor, recordId?})`; only an exact `true` allows, it runs under a timeout, and a throw or
   timeout fails closed. A page reads a collection only through its class: a collection without
   `access` cannot be used on a page.
2. **Anchors come from trusted places only.** `read` and `update` are decided on the anchor of
   the stored record; `create` on the anchor the runtime substituted into `createRecord.set`
   from the page's route context (the field is not a form field, so the browser cannot set it);
   `list` on the anchor bound in the query's `where`, or `null` for a list across anchors, in
   which case each returned record is also authorized for `read` on its own anchor (once per
   anchor per request). A host rule re-runs on every request, so a role or data change applies
   on the next request.
3. **Operations are granted per installation.** `local-installation-config` gains
   `collectionOperations: {collection: [read|list|create|update]}`; its keys must be granted
   `collections`. For a collection with `access`, the runtime withholds every page that uses an
   operation not granted; a collection without `access` keeps the ADR-0012 behaviour (slot
   reads and saves need only the collection grant).
4. **Page trees get record nodes; slot trees do not.** UI trees gain `queries` (a data source
   `{query: {collection, where?, limit?}}`, at most 2 `where` fields, limit 1 to 50, default
   20), `link` nodes (`{label, page, context?}` to a page of the same feature on the same
   surface) and `form.submit.createRecord {collection, set?}`. The runtime refuses at load:
   queries, links and creates in slot trees; buttons, host actions and forms that neither save
   nor create in page trees; links to unknown pages; a page collection without `access`; more
   than 4 record sources and queries per tree.
5. **Lists are bounded, not paged (tentative).** The SDK scans at most 200 records per query
   (`QUERY_SCAN_LIMIT`), keeps those that match `where`, sorts by (`createdAt`, `id`), cuts to
   the limit and reports `truncated`. No cursors in phase A; a second feature with long lists
   needs indexed paging in the storage port.
6. **One page submit route.** The browser posts a `page-submit-request` (`surface`, `slug`,
   `pageContext`, `feature`, `pageId`, `formId`, `values`, `expectedVersion?`,
   `idempotencyKey`) to the host's same-origin `POST /api/eachform/page-submit`
   (`handlePageSubmitRequest`). The SDK derives tenant and actor from its session, re-resolves
   the page by slug for the actor (the page route's checks), requires the form to render now,
   checks `values` against the form, and then:
   - create: record = values + runtime `set`; validate against the collection schema; authorize
     `create` on the anchor; id = first 32 base64url characters of
     `sha256("eachform.page.create", tenant, feature, collection, actor, idempotencyKey)`; save
     with compare-and-set against "absent", so a retry of the same attempt is a replay;
   - update: `expectedVersion` required; read the stored record (missing: 404); authorize
     `update` on its stored anchor; merge the form's fields over it; validate; compare-and-set.
     Refusals: page or record not there for the actor 404, access class refuses 403, stale version
     409 with `current`, invalid values 422 with `errors`, host rule error or timeout 503. Every
     write and refusal after identification goes to `onSubmitAudit` with `page` set.
7. **The catalog advertises storage (catalog version 2).** `exportCatalog` now always emits
   `catalogVersion: 2` with `storage`: view kinds, field types, limits, and per surface the
   `recordContext` and access classes (description, anchor, operations, roles; never
   `authorize`). Plans declare `collections` (record schema, access class, anchor, indexes,
   limits) and `list`, `detail`, `create` and `edit` views over them, with links; `eachform plan
   build` lowers collections to `storage.json` and views to page trees. The catalog stays a
   usability layer: the runtime and the SDK enforce every rule above on their own.
8. **Managed mode (tentative).** Managed snapshots carry no `collectionOperations`, so a page
   that uses a collection with `access` is withheld in managed mode until the snapshot format
   and the control plane grant operations. _Superseded by ADR-0017 (2026-12-04):_ the signed
   snapshot now carries optional `collectionOperations` per installation, set by the publisher
   and enforced by the managed runtime exactly as in local mode.

## Alternatives considered

- **A host rule per collection (ADR-0012 `records.authorize` style):** per-feature host code.
  Access classes are written once and reused by every feature that anchors to the same entity.
- **Anchor sent by the browser:** a forged anchor would move records to another job. The anchor
  comes from the route context through the runtime (`set`) or from the stored record.
- **Runtime-side list filtering by host policy:** the runtime cannot call host policy; the SDK
  filters with the host's rule after the runtime admits the query.
- **Cursor pagination now:** needs an ordered index in the storage port; deferred with a bound
  and `truncated` so pages never silently show partial data as complete.

## Consequences

- A host writes one access class per kind of anchor (the reference app: `job-anchored`, reusing
  `canAccessJobEvidence`). Features choose a class; they cannot widen it.
- Catalog and contract digests change once (catalog v2, `recordId` context), so existing plans
  re-pin deliberately; the scheduled-jobs bundle digest is unchanged.
- Page trees can no longer contain buttons (they could not before either, now by a dedicated
  check), and slot trees cannot contain links or queries.
- Lists over more than 200 records of a tenant's collection are truncated.

## Verification

- Protocol: `page-submit-request` and additions to `ui-tree`, `slot-resolution`,
  `page-response`, `feature-storage`, `local-installation-config`, `capability-catalog`,
  `feature-plan`, `submit-audit-event`; valid and invalid fixtures; Rust and TS conformance.
- Runtime: `crates/runtime/tests/collection_pages.rs` (load, refusals, cross-feature refusal,
  substituted resolution, uniform not-found).
- SDK: `packages/server-sdk/src/page-records.test.ts`, `catalog.test.ts`; React:
  `eachform-page-submit.test.tsx`, `validate-pages.test.ts`; CLI: `plan/check.test.ts`,
  `plan/lower.test.ts`.
- End to end: `tests/e2e/src/equipment.e2e.ts`. Results: `docs/phase0/m2-slice4-collections.md`.

## Addendum: fixed values on create views

Phase B (Customer Issue Tracking on the frozen integration) could not fix a new record's initial
status. The wire protocol and the SDK already supported it (`createRecord.set` takes literals and
the SDK merges them before validating); only the plan language lacked it. Create views now take
`set: { <field>: { "const": <literal> } }`. The checker validates each constant against the
collection's record schema and counts it toward required fields; it refuses the anchor, fields the
form also asks for and unknown fields. A browser-sent value for a fixed field is refused as invalid.
This is plan language only: no host, SDK or runtime change, and existing plans lower
byte-identically. See `docs/phase0/m2-slice4-collections.md`, "Follow-up: create-view constants and
schema diagnostics".
