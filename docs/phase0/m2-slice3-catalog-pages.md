# M2 slice 3: Capability Catalog, feature plans and generic pages

Third M2 slice (`docs/eachform-self-service-implementation-plan.md`). It covers three things:

- The host exports a **Capability Catalog** derived from its registrations.
- A trusted, declarative **FeaturePlanV1** is checked against that catalog and lowered into an
  ordinary bundle.
- The reference app integrates **generic pages with navigation** once, so a page feature needs
  no host code.

Decisions: ADR-0015.

Branch `wp/m2-catalog-collections`, based on the unmerged slice 2 branch (`d85a740`). Same WSL2
machine and pins as slice 2: Node 26.14.0, pnpm 12.25.1, rustc 1.100.1, Docker Desktop 29.8.0.

## What was built

| Layer            | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Protocol         | Seven documents: `navigation-request`, `navigation-resolution`, `page-request`, `page-resolution`, `page-response`, `capability-catalog`, `feature-plan`.<br><br>Additions to existing documents: contract `pageSurfaces` (omitted when empty, so digests are unchanged), manifest `pages` and `requires.pageSurfaces`.<br><br>Fixtures, semantic checks and conformance tests in both Rust and TS.                                                                                                                                                                                                                                                                            |
| Runtime          | Signed routes `POST /v1/resolve-navigation` and `POST /v1/resolve-page`. Pages are loaded from bundles and verified like panels.<br><br>The runtime refuses at load:<ul><li>forms and buttons on pages;</li><li>slug collisions per (tenant, surface);</li><li>a page surface missing from `requires`.</li></ul>Navigation lists only pages that would be served, and the kill switch applies.<br><br>Not-found is one document whatever the reason.                                                                                                                                                                                                                           |
| Server SDK       | `pageSurface()`, which takes a required `authorize` and allowlisted resources.<br><br>Page and navigation calls:<ul><li>`listNavigation`, filtered by the runtime, `audience` and `authorize('navigate')`;</li><li>`resolvePage`, filtered by the runtime, `audience`, `authorize('open')` and the panel checks;</li><li>`handlePageRequest`, which answers with a uniform 404.</li></ul>Catalog calls: `exportCatalog`, `writeCatalog`, `checkCatalog`. Every registration also accepts `catalog: {authorable, meaning, relationships}`.<br><br>The fake runtime serves both new routes.                                                                                      |
| React SDK        | `<EachformPage page pageContext components>`. It validates the panel and refuses interactive nodes, then renders with the host's components.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| CLI              | `eachform plan check <plan> --catalog --contract [--json]` and `eachform plan build … --out <dir>`.<br><br>Every diagnostic has a stable code, a JSON pointer and an alternative. The lowering is deterministic.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Reference app    | One-time integration:<ul><li>a `custom.page` surface and a `jobs.list` resource;</li><li>catalog metadata on `jobs.get`;</li><li>`/custom/[slug]`, `/api/eachform/pages` and the layout's navigation entries;</li><li>catalog export and drift check.</li></ul>The fixture plan `eachform/plans/scheduled-jobs.plan.json` defines:<ul><li>`scheduled-jobs`, a list page with navigation;</li><li>`job-summary`, a detail page with route context `jobId`.</li></ul>The plan is installed for tenant A only (local config generation 3). Its audience is supervisor and admin. The app's rule (`canOpenFeaturePages`) also lets only supervisors and admins open feature pages. |
| Tooling and docs | `refapp:contract` writes the catalog, and `refapp:contract-check` checks it. `refapp:runtime-config` builds every `eachform/plans/*.plan.json` into `features/<name>` before `dev pin`.<br><br>Docs: ADR-0015; protocol README sections "Pages and navigation" and "Capability Catalog and feature plans"; rows in the reference app and e2e READMEs.                                                                                                                                                                                                                                                                                                                          |

## Catalog excerpt

`apps/reference-field-service/eachform/contracts/fieldservice.catalog.json`

- Digest: `sha256:301f2857532b04680beef204f44eeb8866cafbc407f78e89945b86c907e711f7`
- Contract: `sha256:0aaeac47b0e5e73fadbca44f8d7ccc3b2ea0a572ac662ba9be4cc5b579c29042`
- Diagnostics: none

| Capability                     | Authorable | Permissions                      | Relationships                                                                               |
| ------------------------------ | ---------- | -------------------------------- | ------------------------------------------------------------------------------------------- |
| `pageSurface:custom.page`      | yes        | `jobs.read`                      | reads `resource:jobs.list`, `resource:jobs.get`; names `/jobId` (job) → `resource:jobs.get` |
| `navigation:custom.page`       | yes        | `jobs.read`                      | opens `pageSurface:custom.page`                                                             |
| `resource:jobs.list`           | yes        | `jobs.read`                      | names `/items/id` (job) → `resource:jobs.get`                                               |
| `resource:jobs.get`            | yes        | `jobs.read`                      | names `/jobId` (job)                                                                        |
| `slot:job.details.sidebar`     | no         | `jobs.read`, `inspections.write` | reads `resource:jobs.get`; triggers `action:jobs.recordInspection`                          |
| `action:jobs.recordInspection` | no         | `inspections.write`              |                                                                                             |
| `hook:job.beforeComplete`      | no         |                                  |                                                                                             |

Renderer support:

- `nodes`: stack, text, badge, alert, keyValue, when, form, checkbox, input, select, list, button
- `pageNodes`: stack, text, badge, alert, keyValue, when, list

`jobs.list` has this `meaning`: "valueCents is the quoted job value in US cents. status scheduled
and in_progress are open work; completed is closed. scheduledFor is a calendar date (YYYY-MM-DD);
technicianName is empty when nobody is assigned."

## Installed pages

Built by `refapp:runtime-config`:

```sh
eachform plan build apps/reference-field-service/eachform/plans/scheduled-jobs.plan.json \
  --catalog …/fieldservice.catalog.json --contract …/fieldservice.contract.json \
  --out target/refapp-runtime/features/scheduled-jobs
```

Output:

```text
warning plan.binding.optional_context at /pages/job-summary/view/source/input/jobId: context field `jobId` is optional, but input `jobId` is required: the page is not found without it
  instead: Open the page only with this context (no navigation entry), or bind a literal.
wrote 3 files to target/refapp-runtime/features/scheduled-jobs
manifest sha256:1cdba96815b4e24557da52ecb4ddb4497cbda1268a34e465802ca17b0068104e
```

`eachform dev pin` then pinned:

| Item                    | Digest                                                                    |
| ----------------------- | ------------------------------------------------------------------------- |
| contract                | `sha256:0aaeac47b0e5e73fadbca44f8d7ccc3b2ea0a572ac662ba9be4cc5b579c29042` |
| installation-compliance | `sha256:c24c2bbe075f9f7251ccd82e4294d1e4ecd322e0164fabe890020ebf4f100edd` |
| scheduled-jobs          | `sha256:1cdba96815b4e24557da52ecb4ddb4497cbda1268a34e465802ca17b0068104e` |

The two pages:

- **`/custom/scheduled-jobs`** ("Scheduled jobs", navigation order 10). It lists
  `jobs.list {status: "scheduled"}`, one row per job: a key-value block (Job, Customer, Scheduled
  for, Technician) and a Status badge.
- **`/custom/job-summary?jobId=…`** (no navigation entry). It shows `jobs.get {jobId: slot.jobId}`:
  Job, Status badge, Verified photos, Checklist complete.

The warning is expected: the detail page is reached only with a job id.

## Unsupported-capability diagnostic

This is the real catalog with a modified plan. One page's source is an action, and the other's
surface is a slot. Output of `eachform plan check`, verbatim:

```text
error plan.capability.unavailable at /pages/scheduled-jobs/view/source/resource: resource `jobs.recordInspection` is not in the catalog
  instead: Read one of the resources this surface offers: `jobs.list`, `jobs.get`.
error plan.capability.unavailable at /pages/job-summary/surface: page surface `job.details.sidebar` is not in the catalog
  instead: Use an authorable page surface: `custom.page`.
error: the plan has errors (see above)
```

Exit status 1.

An unusable surface is reported once: its context bindings are not checked again. The first run
of this check also printed a cascaded `plan.context.unsupported` with "(none)" as the
alternative; the checker was fixed and the fix has a test.

Diagnostic codes covered by `packages/cli/src/plan/check.test.ts`:

- `plan.schema`
- `plan.pin.stale_catalog`, `plan.pin.stale_contract`, `plan.pin.catalog_contract_mismatch`
- `plan.capability.unavailable`, `plan.capability.not_on_surface`
- `plan.context.unsupported`
- `plan.binding.unknown_field`, `plan.binding.type_mismatch`, `plan.binding.direction`,
  `plan.binding.missing_required`, `plan.binding.optional_context`
- `plan.permission.missing`, `plan.permission.unknown`, `plan.permission.unused`
- `plan.navigation.unsupported`, `plan.navigation.requires_context`
- `plan.page.slug_conflict`
- `plan.view.items`

## Authorization results (`tests/e2e/src/custom-pages.e2e.ts`)

This runs against:

- the real runtime binary;
- the built app under `next start`;
- Postgres and Chromium.

| Who                             | Navigation entry | `/custom/scheduled-jobs`                                                           | `POST /api/eachform/pages`                                                 |
| ------------------------------- | ---------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Tenant A supervisor             | shown            | 200: the three scheduled tenant A jobs; no in-progress, completed or tenant B jobs | 200 `page-response`, the three scheduled tenant A job ids, no tenant B ids |
| Tenant A admin                  | shown            | 200 (detail page for an own job also 200)                                          |                                                                            |
| Tenant A technician             | none             | 404                                                                                | 404 `{"error":"not_found"}`, identical to an unknown slug                  |
| Tenant B supervisor             | none             | 404                                                                                | 404, identical to an unknown slug                                          |
| Tenant A admin, tenant B job id | n/a              | `/custom/job-summary?jobId=job_birch_standard`: 404 (`jobs.get` re-authorizes)     |                                                                            |
| Any caller, `tenantId` in body  | n/a              | n/a                                                                                | 400: refused, never used                                                   |

In every browser test, every request went to the app's origin and none went to the runtime.

The refapp DB tests (`src/server/eachform-pages.db.test.ts`) cover the same rule with the fake
runtime. They include a runtime that wrongly serves tenant A's page to tenant B: tenant B still
sees only its own jobs, because `jobs.list` is scoped by the session.

## Commands and exit status

Run one at a time; `mise run infra:up` was already up.

| Command                                                                            | Exit | Result                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise x -- pnpm exec tsc -b`                                                       | 0    |                                                                                                                                                                                                                                                                                                                                          |
| `mise run ts:lint`                                                                 | 0    | Clean, after fixing the new code's findings (unsafe assertions, `toSorted`, function scoping)                                                                                                                                                                                                                                            |
| `mise x -- cargo fmt --all -- --check`                                             | 0    |                                                                                                                                                                                                                                                                                                                                          |
| `mise run rust:lint`                                                               | 0    |                                                                                                                                                                                                                                                                                                                                          |
| `cargo nextest run -p eachform-protocol -p eachform-runtime`                       | 0    | 312 passed, 12 skipped (`pages.rs`: 6 passed)                                                                                                                                                                                                                                                                                            |
| `vitest run packages/server-sdk packages/cli packages/react-sdk packages/protocol` | 0    | 2785 passed, 108 skipped                                                                                                                                                                                                                                                                                                                 |
| `mise run refapp:test`                                                             | 0    | 15 files, 117 tests                                                                                                                                                                                                                                                                                                                      |
| `mise run e2e`                                                                     | 0    | 7 files, 51 tests (`custom-pages.e2e.ts`: 8)                                                                                                                                                                                                                                                                                             |
| `mise run onboarding:smoke`                                                        | 0    | `{"smoke":"passed"}`, 7 checks; time to first panel 7.1 s (prepared)                                                                                                                                                                                                                                                                     |
| `mise run --continue-on-error check`                                               | 1    | Everything passed except `ts:fmt`, and `ts:fmt` failed only on the two untracked planning docs, which this work does not touch: `docs/eachform-self-service-implementation-plan.md`, `docs/plans/Final-implementation-plan-review.md`.<br><br>`ts:test`: 2973 passed. `rust:test`: 365 passed. `rust:test-protocol-features`: 67 passed. |

## Host lines: one-time vs per feature

**One-time integration** (reference app, counted as added lines from `git diff --numstat` or the
new file's length):

| File                               | Lines | What                                                                                         |
| ---------------------------------- | ----- | -------------------------------------------------------------------------------------------- |
| `src/server/eachform.ts`           | +123  | `jobs.list` (schemas and resolver, ~85), `custom.page` surface (~27), catalog metadata (~10) |
| `src/server/jobs/permissions.ts`   | +8    | `canOpenFeaturePages`                                                                        |
| `app/(app)/custom/[slug]/page.tsx` | 52    | Every feature page                                                                           |
| `app/api/eachform/pages/route.ts`  | 8     | Same-origin page route                                                                       |
| `app/(app)/layout.tsx`             | +13   | Navigation entries                                                                           |
| `src/scripts/export-contract.ts`   | +24   | Catalog write and drift check                                                                |

**Per feature: zero host code lines.** Adding `scheduled-jobs` took:

- a plan file (`eachform/plans/scheduled-jobs.plan.json`, 50 lines of JSON);
- a `features` entry and an installation in `eachform/eachform.local.json`, both installation
  config.

`refapp:runtime-config` picks up every plan file without changes.

## Managed mode

Pages load through the same `load_feature_dir` path as local bundles. A managed snapshot whose
artifact carries `pages` would therefore be verified by `verify_feature_bundle` and served. This
was not exercised in this slice.

The build worker does not emit pages: it compiles source bundles, and nothing lowers plans in
the control plane. `docs/adr/0015` records this as tentative. The managed e2e suite
(`e2e:managed`) was not run in this slice.

## Open questions

1. **Where are plans lowered in managed mode?** The options are the build worker (plan as a new
   source kind) or the CLI (lowered bundle pushed as source). Either way, the artifact must keep
   `pages` and the page files.
2. **Page submit path.** Pages refuse forms and buttons. Slice 4 needs a page variant of the
   submit route; it would re-resolve the page by slug, not by slot. It also needs catalog
   version 2 to make actions authorable.
3. **Diagnostics for non-authorable kinds.** Slots, actions and hooks without `catalog` options
   produce no catalog diagnostic. They are explained only by the catalog version rule. Should
   the catalog list them as `info`?
4. **`audience` vs host rule.** Both are applied. The plan's audience can only narrow
   `authorize`. Should the catalog expose the host rule's roles, so planners don't pick an
   audience the host will refuse anyway?
