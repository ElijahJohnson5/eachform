# M2 slice 4 (phase A): feature-owned collections on pages, and Equipment Management

Fourth M2 slice (`docs/eachform-self-service-implementation-plan.md`), phase A. Pages of a
plan-built feature list, read, create and update records of the feature's own collections,
only through an access class the host registered once per page surface, and only with the
operations granted to the installation. The proof feature is **Equipment Management**: equipment
used on a job, built from a plan with no host code of its own.

Decisions: ADR-0016 (and a cross-reference in ADR-0015). Branch `wp/m2-catalog-collections`,
on top of slice 3 (`c01e668`). Same WSL2 machine and pins as slice 3.

## Design as built

| Layer         | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protocol      | New document `page-submit-request`. `ui-tree`: `queries` data source, `link` node, `form.submit.createRecord`. `slot-resolution`/`page-response`: resolved `queries` and `createRecord`, query results `{items, truncated}`. `feature-storage`: `access {class, anchor}`. `local-installation-config`: `collectionOperations`. `capability-catalog` v2: `storage`. `feature-plan`: `collections`, `views`, record bindings, links. `submit-audit-event`: `page`. Semantic checks mirrored in Rust and TS; valid and invalid fixtures; conformance in both. |
| Runtime       | Loads per-installation operations; refuses at load queries, links and creates in slot trees, buttons, host actions and save-less forms in page trees, links to unknown pages, page collections without `access`, operations on non-granted collections, and another feature's collection. Withholds (not found) a page that uses an ungranted operation. Substitutes `where` and `set` scalars (string up to 500 characters, number, boolean) from the route context.                                                                                      |
| Server SDK    | `pageSurface({recordContext, accessClasses})`; `pageContextFrom(surface, query)`; `handlePageSubmitRequest`; page-mode `checkPanel` (access class required, operations allowed by the class); record read, bounded list (200 scanned, sorted by `createdAt`, `id`, `truncated`), create (deterministic id from the idempotency key) and update (compare-and-set), each authorized with roles and then the host rule; 404/403/409/422/503 mapping; audit with `page`. Catalog always v2 with `storage`. Fake runtime serves queries and creates.            |
| React SDK     | `Link` host component (default: plain text), `EachformPage surface submitEndpoint pageEndpoint`, page forms that post to the page submit route and show the refreshed page it returns; a conflict reloads the page through the page route.                                                                                                                                                                                                                                                                                                                 |
| CLI           | `plan check` and `plan build` for `collections` and `list`/`detail`/`create`/`edit` views with links; lowering writes `storage.json`. New diagnostics (e.g. `plan.field.duplicate`, `plan.field.options`). The scheduled-jobs lowering is unchanged (`sha256:1cdba968…68104e`).                                                                                                                                                                                                                                                                            |
| Reference app | One-time: `recordId` route context, `recordContext`, the `job-anchored` access class (reusing `canAccessJobEvidence`), `app/api/eachform/page-submit/route.ts`, `pageContextFrom` and `surface` in `/custom/[slug]`, a `Link` component. Contract and catalog re-exported; scheduled-jobs re-pinned. Equipment: one plan file and one installation entry.                                                                                                                                                                                                  |

## The Equipment plan

`apps/reference-field-service/eachform/plans/equipment-management.plan.json` (pinned to catalog
`sha256:d471ba85…4dcdbe8` and contract `sha256:61ffa216…0fbaba`; lowered manifest
`sha256:8dd76664…bdffe`):

- Collection `equipment`, access class `job-anchored`, anchor `jobId` (entity `job`): `jobId`,
  `name` (1–120), `serial` (1–64), `status` (`ok` | `needs_attention` | `out_of_service`), `notes`
  (up to 500); required `jobId`, `name`, `serial`, `status`; indexes `jobId`, `status`; 4 KiB per
  record, 100 000 per tenant.
- `equipment` (navigation "Equipment"): the organization's jobs (`jobs.list`), each linking to
  `job-equipment?jobId=…`.
- `job-equipment`: the job's equipment (`where jobId = route jobId`), each with an Edit link, and
  an "Add equipment" form whose anchor the runtime sets from the route's `jobId`.
- `equipment-edit`: edit by `recordId`, with a link back to the job's equipment.
- `equipment-attention` (navigation "Equipment needing attention"): equipment with
  `status = needs_attention` across jobs, each with an Edit link.
- All pages: audience supervisor and admin. Installed for tenant A only (local config generation 4) with `collections: ["equipment"]` and `collectionOperations` read, list, create, update.

## Demo

```sh
mise run infra:up
mise run refapp:runtime-config        # builds every plans/*.plan.json, pins the config
mise run runtime:serve                # with EACHFORM_LOCAL_CONFIG=target/refapp-runtime/eachform.local.json
mise run refapp:dev                   # or the e2e stack
```

Sign in as `supervisor@acme.test`: the navigation shows "Equipment" and "Equipment needing
attention". Open a job's equipment from "Equipment", add an item, follow Edit, change its status
to "Needs attention", and find it under "Equipment needing attention". As `tech1@acme.test` or
`supervisor@birch.test` neither entry is shown and every `/custom/equipment…` URL is the app's 404.

## Checkpoint evidence

Invalid record rejected through the API (`equipment.e2e.ts`, verbatim, trace id varies):

```
422 {"type":"about:blank","title":"Invalid values","status":422,"detail":"Some values are not valid.","code":"invalid_values","traceId":"57396ae3a83158c76192e80779fe496d","errors":[{"field":"status","message":"Choose one of the options."}]}
```

Cross-feature refusal (`crates/runtime/tests/collection_pages.rs`,
`a_feature_cannot_name_another_features_collection`; synthetic `feature-b` owns `notes`, granted to
the same tenant):

```
page `items`: the tree does not fit the feature's storage: unknown_collection at data.list
collection `notes` is not declared by the `installation-compliance` feature's storage
```

SDK (`page-records.test.ts`): a forged record id, create anchor, feature or collection never
widens access (drops `record_unauthorized`, `not_found`, `collection_without_access`,
`access_class_unknown`; a forged create anchor is 403).

`tests/e2e/src/equipment.e2e.ts` (11 tests, all passing):

| Case                                                                 | Result                                                      |
| -------------------------------------------------------------------- | ----------------------------------------------------------- |
| Supervisor adds and edits equipment in Chromium                      | Record in tenant A, version 2; only app-origin requests     |
| Admin lists equipment needing attention from the navigation          | Only `needs_attention` items; per-job lists stay per job    |
| Invalid enum, empty name, anchor as a field, tenant in the body      | 422, 422, 422, 400; nothing stored                          |
| Stale version                                                        | 409 `version_conflict` with `current`                       |
| Technician (tenant A) and supervisor (tenant B): navigation and URLs | No entries; `404` for every page URL                        |
| Same users: direct read, update, create through the routes           | Read equals the unknown-page answer (404); writes 404       |
| Tenant A page naming a tenant B job; unknown record id               | Same 404 as an unknown page; create 404                     |
| Job completed, then supervisor downgraded to technician              | Reads stay, create and update 403; then 404 on next request |
| Restart of the app and the runtime (fresh processes)                 | Records survive                                             |

## Commands and exit status

Run one at a time on the WSL2 machine, infra up.

| Command                                                               | Exit | Notes                                                                                                                                           |
| --------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise x -- pnpm exec tsc -b`                                          | 0    |                                                                                                                                                 |
| `mise run ts:lint`                                                    | 0    | First run 1 (19 findings in my files: assertions, `expect` messages, a shadowed name); fixed                                                    |
| `pnpm exec oxfmt --check <changed files>`                             | 0    | 105 files                                                                                                                                       |
| `mise run repo:lint`                                                  | 0    |                                                                                                                                                 |
| `cargo fmt --check`                                                   | 0    | After `cargo fmt` (first check showed diffs in `compat.rs`)                                                                                     |
| `mise run rust:lint`                                                  | 0    |                                                                                                                                                 |
| `cargo nextest run -p eachform-protocol -p eachform-runtime --locked` | 0    | 317 passed. A first run had 1 failure in `runtime_reload a_reload_that_overruns_its_watchdog_makes_the_state_unknown` (timing; passed on rerun) |
| `pnpm exec vitest run packages/server-sdk`                            | 0    | 781 passed                                                                                                                                      |
| `mise run refapp:test`                                                | 0    | 117 passed                                                                                                                                      |
| `mise run e2e`                                                        | 0    | 8 files, 62 tests (custom-pages and equipment included)                                                                                         |
| `mise run onboarding:smoke`                                           | 0    |                                                                                                                                                 |
| `mise run --continue-on-error check`                                  | 1    | Only `ts:fmt`, on the two untracked docs outside this work; ts:test 3118 passed, rust:test 370 passed                                           |
| `mise run e2e:managed`                                                | 0    | 2 files, 15 tests, first attempt (no retry needed)                                                                                              |

## Host lines: one-time vs per feature

| Where                                           | One-time (slice 4)                                  | Per feature (Equipment) |
| ----------------------------------------------- | --------------------------------------------------- | ----------------------- |
| `src/server/eachform.ts`                        | +33/−4: `recordId`, `recordContext`, `job-anchored` | 0                       |
| `app/api/eachform/page-submit/route.ts`         | 9 (new)                                             | 0                       |
| `app/(app)/custom/[slug]/page.tsx`              | +6/−4: `pageContextFrom`, `surface`                 | 0                       |
| `src/ui/eachform-components.tsx`                | +18: `Link`                                         | 0                       |
| `eachform/contracts/*` (generated)              | re-exported                                         | 0                       |
| `eachform/plans/scheduled-jobs.plan.json`       | 2 pins re-pinned                                    | 0                       |
| `eachform/plans/equipment-management.plan.json` |                                                     | new plan (data)         |
| `eachform/eachform.local.json`                  |                                                     | 1 installation entry    |

## Freeze manifest

What Customer Issue Tracking (the next phase) builds against without change:

| Item                                                     | Value                                                                                                                                                |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Catalog                                                  | `catalogVersion: 2`, `sha256:d471ba8585a940cc829b5d562b21fc4aae0e9b81a23f319b017fdffbf4dcdbe8`                                                       |
| Contract                                                 | `sha256:61ffa21672fc20dc30030483c07361981aaa5db8a692167d1b1c955f860fbaba`                                                                            |
| Access classes on `custom.page`                          | `job-anchored` (anchor `job`, context `jobId`; read, list, create, update)                                                                           |
| Record context                                           | `recordId` (`^[A-Za-z0-9_-]+$`, 1–64)                                                                                                                |
| Limits                                                   | list 50 (default 20), 2 `where` fields, 4 views and 4 forms per page, 4 record sources and queries per tree, text 500, 200 records scanned per query |
| Routes                                                   | `POST /api/eachform/pages`, `POST /api/eachform/page-submit`                                                                                         |
| Lowered bundles                                          | scheduled-jobs `sha256:1cdba968…68104e`, equipment-management `sha256:8dd76664…bdffe`                                                                |
| `protocol/schemas/page-submit-request.schema.json`       | `889ad1ec60ccd65f…`                                                                                                                                  |
| `protocol/schemas/ui-tree.schema.json`                   | `beba700c94969d97…`                                                                                                                                  |
| `protocol/schemas/slot-resolution.schema.json`           | `0e0aa441b5247f5c…`                                                                                                                                  |
| `protocol/schemas/slot-response.schema.json`             | `b72c3d1ec621f260…`                                                                                                                                  |
| `protocol/schemas/feature-storage.schema.json`           | `a87c4d13573c833d…`                                                                                                                                  |
| `protocol/schemas/local-installation-config.schema.json` | `03a10a8ebd230d67…`                                                                                                                                  |
| `protocol/schemas/capability-catalog.schema.json`        | `ccc416d670620dd2…`                                                                                                                                  |
| `protocol/schemas/feature-plan.schema.json`              | `9cf3de2f19a396f6…`                                                                                                                                  |
| `protocol/schemas/submit-audit-event.schema.json`        | `57e68f230c596789…`                                                                                                                                  |
| `protocol/schemas/common.schema.json`                    | `9f377198990ed3e9…`                                                                                                                                  |

## What a second feature may need that was not built

- **Paging:** lists scan at most 200 records per query; a busy tracker needs cursors and an
  ordered index in the storage port.
- **Deletes and archive:** no `delete` operation.
- **Other anchors:** only `job-anchored` exists; a feature about customers or users needs the host
  to register another class (one-time host work, not per feature).
- **Actor-scoped rules:** the host rule receives the actor and anchor, but plans cannot express
  "my records" filters (`where` binds literals and route context only, not the actor).
- **Text search, sorting other than creation order, counts, dates:** none.
- **Host actions from page forms:** refused by design; a page that must change host state needs a
  later decision.
- **Managed mode:** snapshots carry no `collectionOperations`, so these pages are withheld there.

## Open questions

- Should `pageContextFrom` move into a framework adapter (Next.js) rather than the server SDK?
- Should an unanchored `list` be a separate operation the host can deny (today: allowed when the
  class allows `list`, then each record is checked for `read`)?
- Where are plans lowered in managed mode, and how does the control plane grant operations?

## Phase B: Customer Issue Tracking on the frozen integration

A second, distinct feature installed against the integration frozen at `8f2c924` (the freeze
manifest above), with **no change** to `packages/**`, `crates/**`, `protocol/**`, the app's code,
contract, catalog or the other plans. It is a plan file, one feature and one installation entry
in the local config, and an e2e file.

**Verdict: partially.** Every behaviour the product owner asked for works end to end, through the
frozen surface, access class, routes, runtime and SDK, with zero host lines. One requirement is
met only by convention: "status starts at open" is the first choice the member makes on the
create form, not a value the feature fixes (see the gap below). Changing status "from the queue"
is one click away (a link per queue row to the issue's status page), not an inline control.

### The plan

`apps/reference-field-service/eachform/plans/customer-issue-tracking.plan.json` (same pins as
Equipment: catalog `sha256:d471ba85…4dcdbe8`, contract `sha256:61ffa216…0fbaba`; lowered
manifest `sha256:a3edb47e6f8fa230eaae970f6def078d1762b253ecaf8406b5a3de983447dbe1`). The
equipment-management (`sha256:8dd76664…bdffe`) and scheduled-jobs (`sha256:1cdba968…68104e`)
digests are unchanged.

- Collection `issues`, access class `job-anchored`, anchor `jobId` (entity `job`): `jobId`,
  `summary` (1–120), `details` (up to 500), `category` (`quality` | `damage` | `billing` |
  `schedule` | `other`), `severity` (`low` | `medium` | `high`), `status` (`open` |
  `in_progress` | `resolved`); all but `details` required; indexes `jobId`, `status`; 4 KiB per
  record, 100 000 per tenant.
- `issue-queue` (navigation "Issue queue", order 30): two list views, `status = open` and
  `status = in_progress`, across jobs; each row links to "Change status" and "Job's issues".
- `issues` (navigation "Issues by job", order 31): the organization's jobs (`jobs.list`), each
  linking to `job-issues?jobId=…`.
- `job-issues`: the job's issues (`where jobId = route jobId`, all statuses) with a "Change
  status" link each, and a "Log an issue" create form (anchor from the route's `jobId`).
- `issue-status`: a detail view of the issue (`recordId`) and an edit form with only `status`,
  with links back to the queue and to the job's issues.
- All pages: audience supervisor and admin. Installed for tenant A only (local config generation 5) with `collections: ["issues"]` and `collectionOperations` read, list, create, update.

### Authoring diagnostics

`eachform plan check` on the plan as written above: `plan ok` on the first run (exit 0). The
probes below are variants written to express the requirements more directly; each output is
verbatim.

| Probe                                                                        | Diagnostic                                                                                                                                                                                                                                                              | Classification                                                                                                                                    |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create view with `"set": {"status": {"const": "open"}}`, no status field     | `error plan.schema at /: not a valid feature plan (schema): schema: /pages/job-issues/views/1: must have required property 'source'; /pages/job-issues/views/1: must NOT have additional properties; /pages/job-issues/views/1: must match exactly one schema in oneOf` | Missing capability (fixed values on create). The message is also misleading: it reports the resource-view branch (`source`) for a collection view |
| Create view without a status field                                           | ``error plan.create.missing_required at /pages/job-issues/views/1/fields: a new record needs `status`, which the form does not ask for`` / ``instead: Add a field for each of `status` (the anchor comes from the route context).``                                     | Correct refusal; consequence of the same gap                                                                                                      |
| Status select with only `open` labelled (`options: {"open": "Open"}`)        | `plan ok`; lowered select still offers `open`, `in_progress`, `resolved` (unlabelled values shown raw)                                                                                                                                                                  | Not a restriction: `options` only labels. Not usable to fix the initial status                                                                    |
| Status control inside the queue list (`{field: status}` in a list view)      | `error plan.field.kind at /pages/issue-queue/views/0/fields/4: a list view shows values ({ "label", "value" }), not form fields` / `instead: Write { "label": "…", "value": { "field": "<record field>" } }, or use an edit view.`                                      | Missing capability (row actions); worked around by a link to an edit page                                                                         |
| One queue list for `open` or `in_progress` (`const: ["open","in_progress"]`) | `error plan.schema at /: … /pages/issue-queue/views/0: must have required property 'source'; /pages/issue-queue/views/0/where/status/const: must be string; … must be number; … must be boolean; … must be null`                                                        | Missing capability (set membership in `where`); worked around by two list views                                                                   |
| Queue sorted by severity (`"sort": "severity"`)                              | `error plan.schema at /: … must have required property 'source'; … must NOT have additional properties; … must match exactly one schema in oneOf`                                                                                                                       | Missing capability (known, listed above); queue is in creation order                                                                              |
| A view over `equipment-management/equipment`                                 | ``error plan.collection.foreign at /pages/issue-queue/views/1/collection: `equipment-management/equipment` names another feature's collection; a plan may only use its own collections``                                                                                | Correct refusal (cross-feature isolation at authoring time)                                                                                       |

Every `plan.schema` diagnostic ends with the same hint, which is stale since collections exist:
`instead: Follow protocol/schemas/feature-plan.schema.json: planVersion 1, feature, pins,
permissions and pages with one list or detail view each.`

### Where the proof falls short

- **Requirement:** an issue's status starts at `open`.
- **Plan tried:** create view `log` without a `status` control and with
  `"set": {"status": {"const": "open"}}`; then with only `open` labelled in `options`.
- **Result:** the first is `plan.schema` (above; without `set` it is
  `plan.create.missing_required`); the second passes but offers every status. Shipped instead: a
  required status select (placeholder first), so a member can log an issue directly as
  `in_progress` or `resolved`.
- **Frozen place that would change:** the plan language only. The wire protocol already allows it:
  `ui-tree` `createRecord.set` takes literals as well as `slot.*` bindings, and the SDK merges
  `set` over the form values before validation. `feature-plan.schema.json` (`collectionView` has
  no `set`) and `packages/cli/src/plan/{check,lower}.ts` (lowering writes only the anchor into
  `set`; `plan.create.missing_required` counts only form fields and the anchor) do not expose it.
- **Proposed reusable capability:** `set` on `create` views: `{field: {const: …}}` for record
  fields that are not form fields, checked against the field's schema (literal type, enum
  membership) and counted toward the required fields; lowered to `createRecord.set`. Useful for
  any workflow-style collection (initial state, source, kind).

Smaller gaps, worked around inside the plan: no per-row form or action in a list (a link per row to
an edit page instead), no `in`/set membership in `where` (two lists), no sort other than
creation order, no allowed-transition rules (any status can be chosen from any status, including
back to `open`). Host policy, by design and not a gap: the `job-anchored` class makes a
completed job's issues read-only, so an issue logged on a job that is then completed can no longer
be resolved through these pages.

### End-to-end evidence

`tests/e2e/src/issues.e2e.ts` (13 tests, all passing), against the real runtime, the built app
and Chromium:

| Case                                                                                                                      | Result                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Supervisor: all five navigation entries; logs an issue on a job; queue: open → in progress → resolved                     | Queue shows it under In progress, then not at all; job's issues show `resolved`; record version 3; only app-origin requests                                          |
| Admin: queue across jobs; per-job lists                                                                                   | Queue `open: ["Invoice total wrong"]`, `inProgress: ["Crew arrived late"]`; resolved excluded                                                                        |
| Coexistence with Equipment and Scheduled jobs                                                                             | Equipment attention list, job equipment and Scheduled jobs pages work; neither list shows the other's records; records stored under their own feature and collection |
| Equipment id on `issue-status`; issue id on `equipment-edit`                                                              | Same as the unknown-page answer: `404 {"error":"not_found"}`                                                                                                         |
| Issue status form on an equipment id; equipment form on an issue id; wrong `feature` for a page; wrong page for a feature | `404 … "code":"not_found"` ("This form or button does not exist."); nothing written                                                                                  |
| Equipment values (`name`, `serial`, …) to the issue create form                                                           | `422 … "code":"invalid_values"`                                                                                                                                      |
| Invalid enum (severity, status, category), missing, empty, too long summary, anchor as a field                            | 422 each (below); nothing stored                                                                                                                                     |
| `details` over the protocol's 500 code points                                                                             | 400 `bad_request` (`submit-request` field value bound; the form's control caps it at 500)                                                                            |
| Stale version                                                                                                             | 409 `version_conflict` with `current` (version 2, `in_progress`)                                                                                                     |
| Technician (tenant A) and supervisor (tenant B): navigation, page URLs                                                    | No entries; 404 for `/custom/issue-queue`, `/custom/issues`, `job-issues`, `issue-status?recordId=<tenant A issue>`                                                  |
| Same users: read by known id, queue, job list, update, create                                                             | Reads equal the unknown-page 404; writes 404; nothing changed                                                                                                        |
| Tenant A page naming a tenant B job; unknown record id                                                                    | Unknown-page 404; create 404                                                                                                                                         |
| Job completed; then supervisor downgraded                                                                                 | Issues readable, status change and log 403 (other open job still 200); after downgrade 404 on the next request                                                       |
| Restart of the app and the runtime (fresh processes)                                                                      | Issue survives (`Shade cloth torn (open)`)                                                                                                                           |

Response bodies verbatim (trace ids vary; the labels on the left and `…` elisions are mine),
printed by the test with `E2E_VERBOSE=1`:

```
cross-feature: equipment id on issue-status        404 {"error":"not_found"}
               issue id on equipment-edit          404 {"error":"not_found"}
               issue form on an equipment id       {"type":"about:blank","title":"Not found","status":404,"detail":"This form or button does not exist.","code":"not_found","traceId":"8e9e2377a354bf24f3f1b422e47fc9ef"}
               equipment values to the issue form  {"type":"about:blank","title":"Invalid values","status":422,"detail":"Some values are not valid.","code":"invalid_values","traceId":"736a4e4290fa250244a9c9cbaf46afdb"}
direct access (supervisor@birch.test): read 404 {"error":"not_found"}; update and create {"type":"about:blank","title":"Not found","status":404,"detail":"This form or button does not exist.","code":"not_found",…}
invalid:  {"type":"about:blank","title":"Invalid values","status":422,"detail":"Some values are not valid.","code":"invalid_values","traceId":"90b9a786cd9c2f60c75bbe13f780ddaa","errors":[{"field":"status","message":"Choose one of the options."}]}
          … "errors":[{"field":"severity","message":"Choose one of the options."}]
          … "errors":[{"field":"summary","message":"This field is required."}]
          … "errors":[{"field":"summary","message":"This value is not allowed."}]       (empty)
          … "errors":[{"field":"summary","message":"Must be at most 120 characters."}]
stale:    409 {"type":"about:blank","title":"Changed by someone else","status":409,"detail":"This record was changed after you opened it. Review the current values.","code":"version_conflict",…,"current":{"version":2,"value":{"details":"","summary":"Loose cable tie","category":"quality","severity":"low","status":"in_progress","jobId":"job_acme_commercial_high"}},…}
```

### Commands and exit status (phase B)

| Command                                                                         | Exit | Notes                                                                                    |
| ------------------------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------- |
| `node … packages/cli/src/bin.ts plan check … customer-issue-tracking.plan.json` | 0    | `plan ok` first run; 7 probe variants as above (6 exit 1, 1 exit 0)                      |
| `mise run refapp:runtime-config`                                                | 0    | Pins `customer-issue-tracking sha256:a3edb47e…447dbe1`; other digests unchanged          |
| `vitest run src/issues.e2e.ts` (e2e env)                                        | 1, 0 | First run 12/13: over-long `details` is 400, not 422 (my expectation; frozen wire bound) |
| `mise run refapp:test`                                                          | 0    | 117 passed                                                                               |
| `mise run e2e`                                                                  | 0    | 9 files, 75 tests (62 before + 13)                                                       |

### Host lines for the second feature

| Where                                                   | Lines                                       |
| ------------------------------------------------------- | ------------------------------------------- |
| `src/**`, `app/**`, `migrations/**`, contracts, catalog | 0                                           |
| `eachform/plans/customer-issue-tracking.plan.json`      | new plan (data)                             |
| `eachform/eachform.local.json`                          | 1 feature, 1 installation, generation 4 → 5 |

## Follow-up: create-view constants and schema diagnostics

Two generic changes after phase B, on the same branch. Neither names a feature: the checker and
the lowering still read only the catalog, the plan and the record schemas.

### Constant values on create views (`set`)

FeaturePlanV1 `collectionView` takes an optional `set` (additive): `{ "<field>": { "const":
<literal> } }`, 1–7 entries (the wire's `createRecord.set` holds at most 8, the anchor included),
each value a `PlanConstant` (string under the `message` rules, number, boolean or null). Plans
without `set` validate and lower exactly as before.

- **Checker** (`packages/cli/src/plan/check-collection-views.ts` and
  `check-collection-fields.ts`, orchestrated by `check.ts`): `set` only on `create` views
  (`plan.view.members` elsewhere). Per field: `plan.set.unknown_field` (not in the record schema),
  `plan.set.anchor` (the anchor), `plan.set.form_field` (the form also asks for it),
  `plan.set.value` (the literal is not a value of the field: type, `const`, `enum`, string lengths
  in code points, `minimum`/`maximum`/exclusive bounds, `multipleOf`; at `…/set/<field>/const`,
  with the values the field takes as the alternative). Set fields count toward the required
  fields: `plan.create.missing_required` now reads "which the form neither asks for nor fixes"
  and suggests `set`.
- **Lowering** (`lower.ts`): the constants, in field order, then the anchor binding, into the
  form's `createRecord.set`. The tree is canonicalized, so the written order of `set` does not
  change a byte.
- **Protocol**: `protocol/schemas/feature-plan.schema.json` (`set`, `$defs/planConstant`),
  regenerated TS types, the Rust mirror (`PlanView.set`, `PlanConstant`), one valid fixture
  (`valid/feature-plan/create-set.json`) and three invalid ones (`set-binding`, `set-empty`,
  `set-not-scalar`, stage `schema`). No existing fixture digest changed (the expectations diff is
  additions only).
- **Plan language only.** No change to `packages/server-sdk`, `packages/react-sdk`,
  `crates/runtime` or the app's `src`/`app`. Confirmed by reading, not changed: the `ui-tree`
  schema's `createRecord.set` takes literals (`inputValue`), the runtime resolves a literal to
  itself (`Expression::Literal` in `api/handlers.rs`), and the SDK's page submit merges the
  resolved `set` over the form's values before validating the record (`page-submit.ts`). A value
  for a name that is not a form field is refused whole as `invalid_values`
  (`submit-handler.ts` `checkValues`).

**This closes the phase B gap** ("status starts at open"). `customer-issue-tracking.plan.json`'s
log form no longer asks for status and has `"set": { "status": { "const": "open" } }`. Phase B's
verbatim probe for this (create view with `set`, no status field) is now the committed plan
(JSON-equal) and checks `plan ok`.

Lowered manifest digests (`eachform plan build`, and the same in `mise run refapp:runtime-config`):

| Plan                    | Before (`ebd3f57`)                                                        | After                                                                     |
| ----------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| customer-issue-tracking | `sha256:a3edb47e6f8fa230eaae970f6def078d1762b253ecaf8406b5a3de983447dbe1` | `sha256:5e6c52239ef6b33871d5dbcd061dcc0baf15fc3e2b31b336b14ac17fb9d5bc9a` |
| equipment-management    | `sha256:8dd766649bf079cc761960dfad8a7b0789974230b87ea8e5d5e0e5c6eb7bdffe` | unchanged; every file byte-identical (`diff -r`)                          |
| scheduled-jobs          | `sha256:1cdba96815b4e24557da52ecb4ddb4497cbda1268a34e465802ca17b0068104e` | unchanged; every file byte-identical (`diff -r`)                          |

The issue plan's only lowered change is in `pages/job-issues.json`: the `status` select is gone
from form `log`, and its `createRecord.set` is `{"jobId": {"bind": "slot.jobId"}, "status":
"open"}`.

Evidence against both fixtures (`packages/cli/src/plan/reference-plans.test.ts`, against the
committed catalog and contract; views are picked by kind, not by name):

- Customer Issue Tracking: the create view lowers to `set` `{jobId: slot.jobId, status: "open"}`
  and controls `summary`, `details`, `category`, `severity`.
- Equipment Management, variant without the status control and with
  `set: { status: { const: "ok" } }`: checks, lowers to `{jobId: slot.jobId, status: "ok"}`, the
  other controls unchanged.
- Each collection refuses a constant outside its enum, verbatim:
  ``plan.set.value … `status` cannot be fixed to "broken": it is not one of "ok", "needs_attention", "out_of_service"``
  (instead ``Fix `status` to one of "ok", "needs_attention", "out_of_service", or ask for it with a form field.``),
  and the same for issues with `"closed"` against `"open", "in_progress", "resolved"`.
- Each collection refuses the anchor, a form field and an unknown field in `set`
  (`plan.set.anchor`, `plan.set.form_field`, `plan.set.unknown_field`).

`tests/e2e/src/issues.e2e.ts`: the log form has no status control (in the browser and in the
page's tree: controls `summary`, `details`, `category`, `severity`; `createRecord.set`
`{jobId: {bind: slot.jobId}, status: "open"}`); a logged issue is stored with status `open`
(version 1) and is in the queue's open list; a create that carries `status` (`open`,
`in_progress` or `resolved`) is refused whole and nothing is stored. Issues that the queue test
needs in progress or resolved now start open and move through the status page. The refusal,
verbatim (`E2E_VERBOSE=1`; the same for all three values, trace ids vary):

```
422 {"type":"about:blank","title":"Invalid values","status":422,"detail":"Some values are not valid.","code":"invalid_values","traceId":"d04e045ea34395e22b3ecc60eb63c4a3"}
```

### Schema-stage diagnostics

`plan check` used to stop at the first schema error and print Ajv's first five messages as one
diagnostic at `/`. It now reports one `plan.schema` diagnostic (code unchanged) per distinct
problem, at the offending value's JSON pointer (an unknown member: the member itself), naming the
member for missing and unknown members, and with an alternative that says what the object takes.
A failed `oneOf`/`anyOf` is explained by its most relevant alternative: each branch is validated
on its own and the one whose errors sit least at the value itself wins (a collection view is
explained as a collection view, never as "missing `source`"); alternatives that each fail for one
reason merge ("must be string, number, boolean or null"; "must have one of 'view', 'views'").
The stale "pages with one list or detail view each" hint is replaced; problems without a
specific hint get an accurate one-sentence summary of the plan schema.

The explanation is generic and lives in the protocol package (`explainSchema` in
`packages/protocol/src/explain.ts`, a second Ajv instance with `allErrors` and `verbose`, used
only after validation failed); wire validation (`validateSchema`) is unchanged. Unit tests:
`packages/protocol/src/explain.test.ts` (every schema-stage invalid fixture of every document is
explained), `packages/cli/src/plan/check.test.ts` and, on the verbatim inputs below
(`packages/cli/src/plan/regressions/`, JSON-equal to the originals, reformatted),
`reference-plans.test.ts`.

Authoring experiment, round 2 (`draft-2`). Before:

```
error plan.schema at /: not a valid feature plan (schema): schema: /pages/safety/navigation: must NOT have additional properties
  instead: Follow protocol/schemas/feature-plan.schema.json: planVersion 1, feature, pins, permissions and pages with one list or detail view each.
error: the plan has errors (see above)
```

After (the second navigation entry and the field without `type` were in this draft all along;
the model met them one round at a time):

```
error plan.schema at /pages/safety/navigation/placement: must NOT have additional property 'placement'
  instead: Remove `placement`: NavigationEntry takes `label`, `order`.
error plan.schema at /pages/unresolved/navigation/placement: must NOT have additional property 'placement'
  instead: Remove `placement`: NavigationEntry takes `label`, `order`.
error plan.schema at /collections/hazards/record/properties/severity: must have required property 'type'
  instead: Add `type`: StringField takes `type`, `title`, `description`, `enum`, `const`, `minLength`, `maxLength`.
error: the plan has errors (see above)
```

Authoring experiment, round 3 (`draft-3`). Before:

```
error plan.schema at /: not a valid feature plan (schema): schema: /collections/hazards/record/properties/severity: must have required property 'type'; /collections/hazards/record/properties/severity: must have required property 'type'; /collections/hazards/record/properties/severity: must have required property 'type'; /collections/hazards/record/properties/severity: must have required property 'type'; /collections/hazards/record/properties/severity: must have required property 'type'
  instead: Follow protocol/schemas/feature-plan.schema.json: planVersion 1, feature, pins, permissions and pages with one list or detail view each.
error: the plan has errors (see above)
```

After:

```
error plan.schema at /collections/hazards/record/properties/severity: must have required property 'type'
  instead: Add `type`: StringField takes `type`, `title`, `description`, `enum`, `const`, `minLength`, `maxLength`.
error: the plan has errors (see above)
```

Phase B, create view with `set` (probe 1). Before:

```
error plan.schema at /: not a valid feature plan (schema): schema: /pages/job-issues/views/1: must have required property 'source'; /pages/job-issues/views/1: must NOT have additional properties; /pages/job-issues/views/1: must match exactly one schema in oneOf
  instead: Follow protocol/schemas/feature-plan.schema.json: planVersion 1, feature, pins, permissions and pages with one list or detail view each.
error: the plan has errors (see above)
```

After:

```
plan ok (catalog sha256:d471ba8585a940cc829b5d562b21fc4aae0e9b81a23f319b017fdffbf4dcdbe8)
```

The branch choice on a collection view that is still invalid, phase B's `sort` probe (probe 6),
before: the same `required property 'source'` / `additional properties` / `oneOf` triple at
`/pages/issue-queue/views/0`. After:

```
error plan.schema at /pages/issue-queue/views/0/sort: must NOT have additional property 'sort'
  instead: Remove `sort`: CollectionView takes `id`, `kind`, `title`, `collection`, `where`, `limit`, `record`, `anchor`, `set`, `fields`, `links`, `submitLabel`.
error: the plan has errors (see above)
```

Not addressed here (finding 3 of the authoring experiment): the plan schema still refers to
`common` and `feature-storage` definitions an author given only the plan schema cannot see; the
diagnostics now name what an object takes, which covered both rounds above.

### Commands and exit status (follow-up)

| Command                                                                       | Exit | Notes                                                                                      |
| ----------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------ |
| `node packages/protocol/scripts/generate.ts`, `node …/fixture-digests.ts`     | 0    | Types regenerated; 190 digests, the diff only adds `create-set.json`                       |
| `mise x -- pnpm exec tsc -b`                                                  | 0    |                                                                                            |
| `mise run ts:lint`                                                            | 0    |                                                                                            |
| `pnpm exec oxfmt --check` (changed files)                                     | 0    |                                                                                            |
| `mise run repo:lint`                                                          | 0    |                                                                                            |
| `mise run protocol:check`                                                     | 0    | No generated drift                                                                         |
| `cargo nextest run -p eachform-protocol --locked`                             | 0    | 67 passed, conformance included (new valid and invalid fixtures)                           |
| `cargo clippy -p eachform-protocol --all-targets -- -D warnings`, `cargo fmt` | 0    |                                                                                            |
| `pnpm exec vitest run packages/cli packages/protocol`                         | 0    | 19 files, 1533 tests                                                                       |
| `node … bin.ts plan check` on the four verbatim inputs                        | 1, 0 | Rounds 2 and 3 and probe 6 exit 1 with the diagnostics above; probe 1 `plan ok`            |
| `mise run refapp:runtime-config`                                              | 0    | Issue tracking `sha256:5e6c5223…fb9d5bc9a`; equipment and scheduled jobs digests as before |
| `mise run refapp:test`                                                        | 0    | 117 passed                                                                                 |
| `mise run e2e`                                                                | 0    | 9 files, 76 tests (75 before + 1)                                                          |
