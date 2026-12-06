# ADR-0039: Page hierarchy, nested page routes and writable anchors

- **Status:** accepted (parents on `wp/m5-polish`; nested routes, return after save and writable
  anchors on `wp/adr39-nested-pages`, with the deviations listed under each part)
- **Date:** 2026-12-05
- **Spec refs:** §5.5 (catalog), ADR-0016 (feature pages, access classes), ADR-0032 (one route)

## Context

The owner's M5 run built Equipment (a board of checkouts and a list of jobs with "Check out
equipment"), a create page `equipment-checkout?jobId=` and a status page. Three things felt
wrong:

1. Child pages are flat (`/custom/equipment-checkout`) with no way back but the browser's Back
   button.
2. After a save on a child page the person stays there; going back showed a stale list (fixed
   separately: `ServerStateProvider` lets a Next host `router.refresh()` after any write).
3. The jobs list offered completed jobs, and checking out equipment on one was refused (the
   host is right: records about a completed job are read-only). The refusal now says why
   (`denied(reason)` from an access class), but the page should not offer it at all.

## Decision

**Parents.** The lowering gives a page a parent when the page is not in the navigation and
exactly one other page of the same surface links to it. A page that already links back to that
page, or pages that lead to each other with neither in the navigation, have none, so following
parents always ends at a top page. Derived from the plan alone and deterministic. The manifest's
page entry names it (`parent`, a page id); the child's tree no longer starts with a "Back to …"
link (breadcrumbs replace it).

**Nested routes.** The SDK owns the hierarchy, the host owns the route:

- The manifest's `parent` is validated (Rust and TS, conformance fixtures): the parent is another
  page of the feature on the same surface, the chain has no cycle and is at most 3 pages, and a
  page in the navigation has no parent (it is a top page by definition). _Deviation: the last
  rule is new; without it a navigation entry could open a page whose URL sits under another._
- The runtime's page resolution and page response carry the page's `trail` (the pages above it,
  top first, each with its slug, title and the route-context fields its tree reads) and the
  feature's `parents` (slug to parent slug), checked against each other by the semantic stage.
  _Deviation: trail items name the context they read (`context`), so a breadcrumb carries only
  what the page above needs (`?jobId=` to a job's page, never the child's `recordId`)._
- A page's path is the chain of its slugs (`equipment/equipment-checkout`).
  `@eachform/protocol/pages` (a browser-safe subpath) has `pagePath` and `parsePagePath`: 1 to 3
  segments, each a page slug (lower-case letters, digits and single hyphens, so `..`, `.`,
  empty segments and encoded slashes are refused), none repeated. The server SDK's
  `resolvePage({ path })` resolves the last slug and accepts the path only if it is the page's
  own chain; the slug alone (the old flat URL) resolves with `canonical: false` and the page's
  `path`, so the host can redirect. Anything else is the ordinary 404.
- The host wraps its pages in `EachformPageRoutes` with `href(path, context)` and `navigate`
  (its router's push). Links get `path` and `href` (`LinkProps`), so a host `Link` no longer
  builds URLs. `EachformBreadcrumbs` renders the trail through a host-mappable `Breadcrumbs`
  component (default: `nav aria-label="Breadcrumb"`, an ordered list, `aria-current="page"` on
  the last). _Deviation: the host places the breadcrumbs itself (above its `h1`, which it also
  renders), rather than `EachformPage` drawing them inside the page body._
- FieldOps: `app/(app)/custom/[...path]/page.tsx` replaces `[slug]` and redirects old URLs; its
  `Breadcrumbs` matches the job page's "Jobs / job_123" trail. Studio's preview canvas, the
  draft page on the host route (`draftPagePath: '/custom/{path}'`), preview in place and the
  Console's preview nest links and draw breadcrumbs; navigation entries are top pages, so their
  URLs did not change.

**Return after save.** A form has an optional `done: { page, context?, message? }` in the UI
tree: `page` a page slug, `context` expressions like a link's (route context, not the form's
values), `message` a sentence in which `{field}` is a field of the form (checked by the semantic
stage). The runtime refuses a `done` that is not a feature page (page trees) or the feature's own
page (slot trees), like a link target. The lowering adds it to edit and create views on a page
made only of such forms with a parent: back to the parent, carrying the route context the parent reads, saying "Added
{name}" / "Saved {name}" (its first text field) or "Added" / "Changes saved". A plan's
`afterSave` (`false`, or `{ page?, message? }`; PlanOps `setAfterSave`) turns it off or names
another page or message, checked as `plan.after_save.*`. _Deviation: the default return
is only for pages made only of forms; a child page that also lists records (Studio's "Tools on
loan" for a job) keeps the person there, where the list shows what they added, unless the
plan sets its `afterSave`._ After a successful submit the SDK
leaves the message for the target page (memory, and `sessionStorage` for a full load, at most a
minute old), and asks the host to navigate. The target page shows it once in a polite live
region (`output aria-live="polite"`, which exists before its text) through a host-mappable
`Notice` with a Dismiss button. The submit still tells `ServerStateProvider`, so the host's
`router.refresh()` shows the new record. Without `EachformPageRoutes` a form stays on the page
as before. Change facts: `page.parent` and `page.done` are presentation changes (Recommended
publishes them without review), and the change-facts label signature includes `done.message`.

**Writable anchors.** An access class may declare, as catalog metadata, which anchor entities
accept writes: `writable: { field: 'status', not: ['completed'], description }` (the class must
allow create or update). The lowering wraps a resource list's link in `when` over the row's
`field` (`ne` per refused value, `all` for several) when the link opens a page made only of edit
and create forms whose collection uses that class, and the link's anchor context is the row's id
as the list's `names` relationship marks it for the class's anchor entity. _Deviation: only pages
made only of forms; a page that also lists records (the reference Equipment Management plan's
job page) stays open for every row, so a completed job's records can still be seen._ The host
still decides every write. FieldOps declares it for `job-anchored`; the catalog digest changed
and every committed plan was re-pinned. No lowered bundle of the reference plans changed.

## Alternatives considered

- **Nested URLs in this pass.** The hierarchy would have to be in the manifest and in the page
  resolution, with path validation in the server SDK and a new route in the host: too large to
  land safely before the M5′ freeze. The back link is the user-visible half.
- **Breadcrumbs rendered by the host from its own knowledge.** The host does not know which
  feature page leads to which; only the plan does.
- **Disabling refused links in the renderer.** The renderer would need a per-row decision from
  the server (an access-class call per listed row on every render), which costs more than
  describing the rule once in the catalog.
- **Filtering the list through the resource** (`jobs.list { status }`). FieldOps' list takes one
  status; "not completed" is two. The `when` on the link needs no resource change.

## Consequences

- Child pages have a URL under their parent, breadcrumbs back, and forms that return there and
  say what they saved; nothing changes for features without such links, and the reference plans
  lower to the same bytes.
- A plan whose page gains or loses its single linking page changes the manifest (`parent`) and
  its forms' `done`: presentation changes the review states in words ("Puts “Check out
  equipment” under “Equipment”", "After saving, … returns to “Equipment” and says …").
- Hosts that do not adopt `EachformPageRoutes` keep slug-only links and forms that stay put.
- The client bundle grew to about 134 KB minified (limit raised to 144 KB).

## Verification

- Protocol: Rust and TS semantic checks with shared fixtures (`feature-manifest/page-parents`,
  `page-parent-{missing,self,cycle,too-deep,in-navigation,other-surface,not-page-id}`,
  `page-resolution/page-trail`, `ui-tree/page-form-done`, `capability-catalog/writable-anchor`,
  `feature-plan/after-save` and their invalid variants); `crates/protocol/tests/change_facts_pages.rs`;
  `packages/protocol/src/page-paths.test.ts` (`..`, empty segments, too deep, repeated, encoded
  slashes).
- Runtime: `crates/runtime/tests/page_parents.rs` (trail and parents, a `done` that is not a
  feature page refused). Server SDK: `page-paths.test.ts`, `writable-anchor.test.ts`.
- React SDK: `page-routes.test.tsx` (hrefs, breadcrumbs and `aria-current`, return with the
  message once in a polite region, `when`-wrapped row links, `done` validation),
  `page-place.test.ts`. Studio: `draft-places.test.tsx`, `review-pages-text.test.ts`.
- Authoring: `page-parents.test.ts`, `return-after-save.test.ts` (defaults, `afterSave`, the
  checker, writable wrapping with and without the metadata, determinism),
  `ops/apply-after-save.test.ts`, six evals; `reference-plans.test.ts` keeps the reference
  plans' manifest digests.
- End to end: `tests/e2e/src/studio-nested-pages.e2e.ts` builds the owner's Equipment from
  Studio and checks the nested URL and breadcrumbs, the old URL's redirect, 404s for other
  paths, the return with "Checked out Torque wrench" and the new checkout without a reload, the
  link absent on a completed job and present on an in-progress one, a forged checkout on a
  completed job refused, and another organization untouched.
