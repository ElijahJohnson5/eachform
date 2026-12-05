# ADR-0036: Summary views and bounded aggregates under the list access filter

- **Status:** proposed; implemented (E5-3). Caps and the timeout are `tentative` (chosen, not yet
  measured against a real host's authorization latency).
- **Date:** 2026-12-05
- **Spec refs:** adaptive experience plan E5-3 and §13 (adding a view kind); ADR-0011 (storage
  adapters), ADR-0015 (plans), ADR-0016 (feature-owned records), ADR-0027 (change facts), ADR-0029
  (plan operations), ADR-0030 (live preview)

## Context

Tenants ask Studio for at-a-glance numbers: "12 needing attention", "$4,200 open quotes", "jobs by
status". Until now a page could only list records (bounded to 50) or show one, so a count meant
reading every record into the browser, and a total was impossible.

Numbers are a disclosure channel. A count that includes a record the viewer may not read tells
them the record exists (and a sum tells them its amount), even if the record itself is never
shown. The storage adapters are dumb key-value stores (ADR-0011): there is no SQL to push down and
no index on arbitrary fields, and authorization is the host's per-request decision on each
record's anchor (ADR-0016), not something storage knows. The host decides; the feature never does.

## Decision

1. **Plan:** a view of kind `summary` over one of the plan's collections: up to 6 `tiles` (a
   `count` of records, or the `sum` of an `integer`/`number` field, optionally only of records
   whose indexed fields equal literals, with a label, a `number` or `money` format and an optional
   link to another page with literal context) and up to 2 `groups` (count or sum per value of an
   indexed field, the largest `top` 1-12, default 6, and the rest together). A view-level `where`
   narrows everything like a list's (literals or the route context, the anchor only from the
   context field that names it). The checker (`check-summary-views.ts`) refuses anything else
   with stable codes: `plan.summary.empty|id|limit|count_field|sum_field|money|currency|options|
   link_context`, `plan.query.not_indexed`, `plan.field.unknown`, `plan.view.unsupported`, and
   the access checks of a list (`plan.access.*`).
2. **Tree:** the plan lowers to one data source `{ query: { collection, where?, aggregate } }`
   with one measure per tile and group (keyed by its id) and a `summary` node naming them. An
   aggregate is a member of the existing `query` source, never with `limit`, so every path that
   already handles queries (runtime grants, management revision contents, change facts) covers
   it unchanged. At most 8 measures; `where` at most two literals; `groupBy` and `where` only on
   indexes; `sum` only of numeric fields (`compat::check_measure`, enforced where trees meet
   storage).
3. **Storage:** the host SDK runs an aggregate exactly like a page list of the same query
   (`panel-records.ts`: `scanQuery` then `readFilter`, shared code, so they cannot drift): the
   access class's `list` authorization (anchored when `where` filters on the anchor), a scan of
   the records matching `where`, then one `read` decision per stored anchor. A refused anchor
   hides its records; any other failure drops the page (fail closed). The measures are computed
   by one pure function (`aggregateRecords` in `@eachform/protocol`) over the kept bodies, which
   the browser preview reuses for synthetic data, so live and synthetic numbers agree.
4. **Bounds** (`panel-aggregates.ts`): at most `AGGREGATE_SCAN_LIMIT` = 1000 matching records
   scanned and `AGGREGATE_ANCHOR_LIMIT` = 200 anchors decided per aggregate; past either, the
   result says `truncated` and every number is a lower bound (the UI shows "1,000+" and says so).
   Each store and host call keeps its own deadline, and the whole aggregate has
   `AGGREGATE_TIMEOUT_MS` = 5000 (past it the page is dropped with `record_timeout`). Sums are
   exact or `null`: an integer sum past `Number.MAX_SAFE_INTEGER` or a non-finite sum is `null`,
   never a rounded number.
5. **Money** is an integer amount in the minor units of an ISO 4217 `currency` (`money` only for
   an integer `sum`). It does not depend on a money field type: when E5-1's field types land, a
   money field can supply the currency and the checker can require it; until then the plan names
   the currency. Display has one rule for every strip and breakdown: below a million, money is
   exact with its minor digits (`$17,027.00` beside `$1,800.00`, never `$17,027`); from a million
   any number is shortened, truncated so it never reads higher (`$4.2M`), with the exact amount
   for screen readers and as a tooltip. Tiles reflow (fewer per row) rather than clip a value.
6. **Policy:** a summary over a collection the feature already lists is `presentation`
   (`page.content`: its labels), which the Recommended preset permits. It cannot widen data
   exposure: it counts only what a list of the same query shows the same viewer, under the same
   host decisions, and a summary that makes the feature list a collection it did not list before
   changes `records.operations` like a new list view would (reviewed, not presentation).

## Alternatives considered

- **Counting in storage** (`count` on the adapter, or a counter maintained on write): fast, but
  storage does not know who may read which anchor. A storage-side count is either unfiltered
  (leaks) or needs every anchor's decision anyway. Refused; revisit with per-anchor counters only
  if the host can authorize anchors in bulk.
- **Arbitrary query expressions** (ranges, averages, date buckets): more useful, but unbounded and
  unindexed on a key-value adapter. Out of scope; averages and time buckets are a later view kind.
- **Reusing the list's 50-record cap:** counts would stop at 50; too small to be "at a glance".
- **A separate `aggregate` data source kind:** cleaner on paper, but every existing query path
  (runtime grant, management content listing, change facts) would need a new case to stay safe.

## Consequences

- A summary costs one scan of at most 1000 records and at most 200 host decisions per page view.
  On large tenants the numbers are lower bounds, said plainly; exact large counts need a future
  bulk-authorization hook.
- `truncated` reports that the scan stopped, counted before authorization (like a list's), so it
  may say "at least" when the viewer's own visible count is exact. It never hides records.
- Tile links have literal context only (a tile shows numbers, not a record); a summary on a page
  with route context cannot link to that context's list yet.
- The runtime's tree link check walks `link` nodes; summary tile links are not walked yet (a
  `crates/runtime` change requested in the E5-3 report). A broken slug is refused by the plan
  checker and by the host route, never followed.

## Verification

- `packages/server-sdk/src/page-aggregates.test.ts`: a record on a job the technician may not
  read never changes a count, sum or group; counts equal the list of the same query; other
  tenants and refused anchors see no number; a throwing host drops the page; both caps truncate.
- `packages/protocol/src/aggregate.test.ts`, Rust and TS semantic and compatibility fixtures
  (`protocol/fixtures/*/ui-tree/summary-*`, `aggregate-*`, `compatibility/ui-tree-storage.json`).
- `packages/authoring/src/plan/summary-views.test.ts` (checker codes, lowering, determinism);
  `ops/apply-summary.test.ts` (operations, inverses, changelog); evals (`*summary*` cases).
- `crates/protocol/tests/change_facts.rs`: `a_summary_over_a_listed_collection_is_presentation`.
- E2E `tests/e2e/src/summary-view.spec.ts`: Studio request, live preview, publish, a technician
  sees numbers that exclude records they cannot see.
