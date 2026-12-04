# ADR-0015: Capability Catalog, declarative feature plans and generic pages

- **Status:** accepted for local mode; tentative for managed mode (see Decision 7) and for the
  catalog and plan formats beyond version 1
- **Date:** 2026-12-03
- **Spec refs:** spec §4.5 (contracts), §5.1 (manifests), §7 (UI protocol); ADR-0007,
  ADR-0012; `docs/eachform-self-service-implementation-plan.md` (M2 slice 3)

## Context

Up to M2 slice 2 a feature could only add panels to slots the host placed by hand, and a feature
was hand-written source. Self-service features need two things the protocol lacked: a place for
whole feature pages (with navigation) that the host integrates once, and a description of what a
feature may use that a planner (person or agent) can target without reading host code. That
description must never become a second source of authority: identity, authorization and data
stay with the host (CLAUDE.md rules; ADR-0012).

## Decision

1. **Page surfaces are a contract section of their own.** `pageSurfaces` (omitted when empty, so
   existing contract digests are unchanged) declares a surface's version, route `context` schema,
   permissions. The SDK registers it with `eachform.pageSurface(name, {..., resources,
   navigation?, authorize, catalog?})`; `authorize` is required, and only an exact `true` allows.
   A manifest's `pages` map page id → `{surface, slug, title, navigation?, audience?, ui}`; the
   page id is the panel id of its tree, and the route context binds as `slot.*`, so a page is a
   panel that the runtime builds and withholds with the slot code paths.
2. **Navigation is data, filtered three times.** `POST /v1/resolve-navigation` lists a tenant's
   pages on a surface that the runtime would serve (same static checks as a panel, kill switch
   included). The SDK then applies the page's `audience` (roles) and the host's
   `authorize({action: 'navigate'})`. `POST /v1/resolve-page` resolves one page by slug; the SDK
   applies the audience, `authorize({action: 'open'})` and the panel checks of the slot route.
3. **Not found is uniform.** An unknown slug, another tenant's page, a withheld or unauthorized
   page and an invalid route context are the same answer at every layer: `page-resolution`
   without `page` (runtime), `{status: 'not_found'}` (SDK), `404 {"error":"not_found"}` (same-
   origin route) and the app's own 404 page. Page trees cannot contain forms or buttons until a
   page submit path exists (superseded for record forms by ADR-0016: page forms save or create
   feature records; buttons and host actions stay refused); slugs are unique per (tenant,
   surface), refused at load otherwise.
4. **The Capability Catalog is derived, never written.** `exportCatalog` builds it from the same
   registrations as the contract and pins it to the contract digest. It names capabilities as
   `<kind>:<name>`, carries schemas, relationships (`reads`, `triggers`, `opens`, `names`) and the
   renderer's node list. A capability is `authorable` only if the host opted in
   (`catalog: {authorable: true}`), it needs a permission and its schemas have no warnings.
   Actions, hooks, components and slots are never authorable in catalog version 1. The refapp's
   export and drift check (`refapp:contract`, `refapp:contract-check`) cover the catalog.
5. **FeaturePlanV1 is trusted, declarative input with a deterministic lowering.** A plan names
   pages, each a `list` or `detail` view over one authorable resource with inputs bound to
   literals or route context, and display fields. `eachform plan check` reports every problem as
   `{code, severity, pointer, alternative}` against the pinned catalog and contract;
   `eachform plan build` lowers a checked plan into an ordinary bundle (`manifest.json`,
   `pages/<id>.json`, RFC 8785 member order, canonical digests). The lowered bundle installs
   through the local config, `eachform dev pin` and the runtime's bundle verification like any
   other: a plan adds no trust path, and the checker is a usability layer, not a security
   boundary.
6. **Host integration is once per surface, zero per feature.** In the reference app: the
   `custom.page` surface and the `jobs.list` resource (registrations), `app/(app)/custom/[slug]`,
   `app/api/eachform/pages` and the layout's navigation entries. A new page feature is a plan
   file plus an installation; `refapp:runtime-config` builds every `eachform/plans/*.plan.json`.
7. **Managed mode (tentative).** The runtime loads pages from any verified bundle, so a managed
   snapshot with pages works through `verify_feature_bundle`. The build worker does not emit
   pages yet (it compiles source bundles), and the control plane has no plan input. Until slice 4
   decides where plans are lowered in managed mode, pages are local-mode only in practice.
   _Update (ADR-0017, 2026-12-04):_ plans are lowered locally by `eachform plan build`; the
   resulting declarative bundle is pushed as is, and the build worker validates it and passes
   its manifest through, so managed pages work for features without logic.

## Alternatives considered

- **Pages as slots** (a `custom.page` slot): reuses the contract section but leaves no place for
  slug, title, navigation or audience, and slot panels are listed together while a page is
  addressed by slug. Rejected; pages reuse the slot code paths internally instead.
- **Navigation decided by the runtime alone:** the runtime has no host roles beyond the trusted
  context and cannot call host policy. The host's `authorize` stays the authority.
- **Plans executed directly by the runtime:** a second, interpreted feature format with its own
  verification. Lowering to ordinary bundles keeps one verified format.
- **Hand-written catalogs:** drift from the contract. Deriving and pinning makes drift a check
  failure.

## Consequences

- Hosts write one `authorize` rule per surface; they must keep resources' own access rules
  (`jobs.list` is scoped by the session query, not by the page).
- The catalog's `authorable` flag is opt-in per capability; anything not opted in is invisible to
  plans and explained by a diagnostic when opted in but blocked.
- Plans can express read-only pages only. Forms on pages, a page submit path, and actions in
  plans need a later catalog version. (Catalog version 2, ADR-0016, adds feature-owned
  collections, record views and the page submit path; actions in plans remain out.)
- Determinism of the lowering is a compatibility promise: changing the mapping changes bundle
  digests for unchanged plans.

## Verification

- Protocol: fixtures and conformance (Rust and TS) for the seven new documents and the contract
  and manifest additions; `cargo nextest -p eachform-protocol -p eachform-runtime` (312 passed).
- Runtime: `crates/runtime/tests/pages.rs` (load, refusals, navigation ordering and tenancy,
  uniform not-found, malformed requests, kill switch).
- SDK and React: `packages/server-sdk/src/page-route.test.ts`, `catalog.test.ts`,
  `packages/react-sdk/src/eachform-page.test.tsx`.
- Plans: `packages/cli/src/plan/check.test.ts`, `lower.test.ts` (each diagnostic code, pins,
  determinism, CLI exit codes).
- Reference app: `src/server/eachform-pages.db.test.ts`; end to end
  `tests/e2e/src/custom-pages.e2e.ts` (navigation and page for supervisors and admins, uniform
  404 for a technician and another tenant on the URL and the API, browser talks only to the app).
  Results: `docs/phase0/m2-slice3-catalog-pages.md`.
