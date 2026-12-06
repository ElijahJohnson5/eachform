# ADR-0039: Page hierarchy, nested page routes and writable anchors

- **Status:** tentative (parents and back links implemented on `wp/m5-polish`; nested routes,
  return after save and writable anchors proposed)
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

**Parents (implemented).** The lowering gives a page a parent when the page is not in the
navigation and exactly one other page of the same surface links to it. A page that already
links back to that page, or pages that lead to each other with neither in the navigation, have
none, so following parents always ends at a top page. The child's tree starts with a `link` node
back to the parent, labelled as the navigation names it ("Back to Equipment") and carrying the
page context the parent reads. Derived from the plan alone and deterministic; a plan without
such links lowers byte-identically. It uses the existing `link` node, so no protocol, runtime or
host change was needed, and Studio's previews follow it like any link.

**Nested routes (proposed, small follow-up).** The SDK owns the hierarchy, the host owns the
route:

- The manifest's page entry gets an optional `parent` (the page id the lowering derived), so the
  runtime and the SDK know the chain without reading trees. Validated: the parent exists, is on
  the same surface, the chain has no cycle and is at most 3 deep.
- A page's path is the chain of its slugs (`equipment/checkout`), each segment a page slug. The
  server SDK resolves a path: it splits on `/`, refuses empty, `.` or `..` segments, more than 3
  segments or a segment that is not a slug, resolves the last slug like today and accepts the
  path only if it equals the page's own chain (anything else is the ordinary 404). The old flat
  URL (`/custom/checkout`) keeps resolving; the host may redirect it to the nested one.
- The host gives the SDK one `pageHref(path, context)` (FieldOps: `/custom/${path}?…`), used for
  links, breadcrumbs and the back link, replacing `LinkProps`' slug-only URL building. The SDK
  renders breadcrumbs from the chain through a host-mappable `Breadcrumbs` component; the
  lowered back link then becomes redundant and is dropped from the lowering.
- The host's only change is a catch-all route: `app/(app)/custom/[...path]/page.tsx` instead of
  `[slug]`.

**Return after save (proposed).** A form gets an optional `done: { page, context?, message? }`
in the UI tree (lowered from the parent by default for create and edit views on a child page;
a plan may turn it off). After a successful submit the SDK asks the host to open that page
(`navigate(href)`, a Next host `router.push`) and shows `message` once on it as a polite status.
This needs the UI-tree schema, the runtime's link-target check and the change-facts label
signature to know the new place a link lives, which is why it was not done in the polish pass.

**Writable anchors (proposed).** An access class may describe, as catalog metadata, which anchor
entities accept writes: `writable: { field: 'status', not: ['completed'], description }`, a field
of the entity as its `names` resource lists it. When the lowering renders a link from a list of
that entity to a page whose create or edit view uses the access class with the anchor from that
link's context, it wraps the link in a `when` node that hides it for rows the host will refuse.
The host still decides every write (the metadata only avoids offering a refusal), and a host
without the metadata behaves as today. It changes the catalog document (schema, Rust type,
generated TS, every catalog digest and every committed plan pin), so it is its own change.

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

- Child pages always have a way back; nothing changes for features without such links.
- A plan whose page gains or loses a single linking page changes that page's tree (its back
  link), which is a page change like any other.
- The follow-ups above are independent: nested routes, return after save and writable anchors
  can land in any order.

## Verification

- `packages/authoring/src/plan/page-parents.test.ts`: the owner's plan (recorded verbatim as
  `regressions/m5-equipment-checkouts.plan.json`) gives both child pages Equipment as parent
  and "Back to Equipment" first; a page linking back itself gets none; a plan without links has
  no parents and no back links.
- The proposed parts have no verification yet.
