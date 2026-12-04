# M2 slices 3 and 4: catalog, pages, collections and two features on one integration

Branch `wp/m2-catalog-collections`, based on the unmerged slice 2 branch at `d85a740`. Not merged
or pushed. Details: [slice 3](m2-slice3-catalog-pages.md), [slice 4](m2-slice4-collections.md),
[synthetic authoring](m2-synthetic-authoring.md), ADR-0015, ADR-0016.

## Commits

| Commit    | What                                                                                   |
| --------- | -------------------------------------------------------------------------------------- |
| `afd3a9d` | Sample app: allowed origin configured during contract export (slice 1 F13)             |
| `96e1e43` | Protocol: capability catalog, feature plan, page and navigation documents              |
| `69169e6` | Runtime: installed pages and navigation per tenant                                     |
| `8c0e300` | SDK: page surfaces, navigation, catalog export; React `EachformPage`                   |
| `b53083e` | CLI: `eachform plan check` / `plan build`                                              |
| `f214e1b` | FieldOps: generic `/custom/[slug]` route, navigation, `jobs.list`, scheduled-jobs plan |
| `8ada80a` | E2E: custom page navigation and direct access                                          |
| `c01e668` | Docs: ADR-0015, slice 3 report                                                         |
| `1173ae1` | Protocol: page record collections, queries, links, access-class grants                 |
| `19b2834` | Runtime: page record queries, collection operation grants                              |
| `3101fb7` | SDK: reusable host access classes for page records; React list/detail/create/edit      |
| `a940316` | CLI: collections and list/detail/create/edit views in plans                            |
| `1324507` | FieldOps: job-anchored access class, page submit route, Link (one-time)                |
| `c13d4b7` | Fixture: Equipment Management plan and install entry                                   |
| `3bee4cb` | E2E: equipment records                                                                 |
| `8f2c924` | Docs: ADR-0016, slice 4 phase A — **freeze point**                                     |
| `3978a6b` | Fixture: Customer Issue Tracking, plan and install entry only                          |
| `6ace3d5` | E2E: issue tracking beside equipment                                                   |
| `206ee45` | Docs: phase B result                                                                   |
| `ebd3f57` | Docs: synthetic authoring experiment                                                   |
| `f5fa9ce` | CLI/protocol: create-view constants (`set`) and precise schema diagnostics (follow-up) |
| `a4e1b9a` | Fixture: issues start as open with `set`                                               |
| `83b7a5a` | Docs: follow-up and ADR-0016 addendum                                                  |

## Did the second feature work against the frozen integration?

**Yes, with one gap closed afterwards in the plan language only.** Customer Issue Tracking was
written after the freeze at `8f2c924` and changed only its plan, its install entry in
`eachform.local.json`, a new e2e file and docs (`git diff --stat 8f2c924` checked by the lead).
Logging an issue on a job, the queue, changing status, coexistence with Equipment Management,
cross-feature, cross-tenant, role and restart checks all passed on the frozen code (`3978a6b`,
`6ace3d5`). One requirement held only by convention: the plan language could not fix a new issue's
status to `open`, so the log form asked for a status. The follow-up `f5fa9ce` adds `set` constants to
create views. It changes the plan schema, checker and lowering only (no host, SDK or runtime file),
is tested against both fixtures' collections, and leaves Equipment Management and Scheduled jobs
lowering byte-identically. The original phase B outcome is kept in
`m2-slice4-collections.md`.

Worked around inside the plan, not closed: no inline status control in a list (each queue row links
to the issue's status page), `where` takes one value per field (open and in-progress are two lists),
lists are in creation order, and any status can follow any other.

## Per-feature host and policy changes

| Feature                  | Host code | Host policy | What the feature consists of                        |
| ------------------------ | --------- | ----------- | --------------------------------------------------- |
| Scheduled jobs (slice 3) | 0         | 0           | `scheduled-jobs.plan.json` + install entry          |
| Equipment Management     | 0         | 0           | `equipment-management.plan.json` + install entry    |
| Customer Issue Tracking  | 0         | 0           | `customer-issue-tracking.plan.json` + install entry |

One-time FieldOps integration: slice 3 about 230 lines (`custom.page` surface, `jobs.list`, catalog
metadata, the `/custom/[slug]` page, pages API route, navigation in the layout, catalog export),
slice 4 about 66 lines (job-anchored access class, page submit route, Link component).

## Demo

```sh
mise run infra:up
mise run refapp:runtime-config   # builds and pins every eachform/plans/*.plan.json
# then the e2e stack, or runtime:serve with target/refapp-runtime/eachform.local.json and refapp:dev
```

As `supervisor@acme.test`: the navigation shows Scheduled jobs, Equipment, Equipment needing
attention, Issue queue and Issues by job. Add equipment to a job, edit its status to "Needs
attention" and find it on "Equipment needing attention". Open "Issues by job", pick a job, log an
issue (stored as open), then move it to in progress and resolved from "Issue queue". As
`tech1@acme.test` (technician) or `supervisor@birch.test` (tenant-b) none of these entries is
shown, and every `/custom/…` URL is the app's 404.

## Gates on `83b7a5a`

Run one at a time on the pinned Linux toolchain.

| Command                                                                                                                  | Exit | Result                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------ | ---- | -------------------------------------------------------------------------------------------------------------------- |
| Clean clone of the branch, `cp .env.example .env`, `pnpm install --frozen-lockfile`, protocol generate, `mise run check` | 0    | Generate left no diff. ts:test 3149 passed / 109 skipped, rust:test 370 passed / 12 skipped, protocol features 67/67 |
| `mise run onboarding:smoke`                                                                                              | 0    | Level 1 independent-host smoke passed                                                                                |
| `mise run refapp:test`                                                                                                   | 0    | 117/117                                                                                                              |
| `mise run management:test`                                                                                               | 0    | 147/147                                                                                                              |
| `mise run e2e`                                                                                                           | 0    | 9 files, 76 tests (custom pages 8, equipment 11, issues 14)                                                          |
| `mise run e2e:managed`                                                                                                   | 0    | 15/15, first attempt                                                                                                 |

## Open items

- **Managed mode:** snapshots carry no `collectionOperations` and nothing lowers plans in the control
  plane, so record pages are withheld in managed mode; managed page delivery is untested.
- **Who may use record pages:** FieldOps's `custom.page` rule admits only supervisors and admins, so
  technicians cannot use these features. Changing it is one-time host policy, not per feature.
- **Plan language gaps:** no paging cursors (lists scan at most 200 records), no delete, no
  "my records" (actor) filter, one value per `where` field, no sorting, no row actions, no
  transition rules.
- **Completed jobs:** the job-anchored class makes a completed job's records read-only, so an open
  issue on a job that gets completed cannot be resolved.
- **Authoring interface:** the catalog exposes no roles and does not state its own digest, and the
  plan schema refers to definitions outside it (`m2-synthetic-authoring.md`).
- **Unassisted onboarding trial:** still pending; no developer unfamiliar with Eachform was
  available.
