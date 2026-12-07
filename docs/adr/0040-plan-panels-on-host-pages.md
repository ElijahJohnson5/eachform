# ADR-0040: Plan panels on host pages ("Add something here")

- **Status:** tentative
- **Date:** 2026-12-05
- **Spec refs:** §5 (Studio), ADR-0012 (slot records), ADR-0015/0016 (plans, feature pages),
  ADR-0023 (authoring), ADR-0030 (preview in place)

## Context

Studio opened from a job page should let an administrator add something to that page, not
only to pages of a feature's own. Plans could only make pages (`custom.page`); a slot's panel
existed only in handwritten bundles, and a slot read feature records only through the ADR-0012
allowlist (one record per job, by feature id), which a tenant's new feature can never be on.
The runtime refused queries and links in slot trees for the same reason.

## Decision

- A **slot may declare access classes**, the same shape as a page surface's. A slot collection
  whose `access.class` names one is read and listed through it (roles and `authorize` on every
  request, anchor from the query's slot-context binding, `surface` = the slot's name); other
  collections keep the ADR-0012 rule. Creating records stays on pages. The catalog offers a slot
  to plans only with access classes and `catalog.authorable`, and lists its classes under
  `storage.surfaces` (the catalog semantic check now accepts a slot key there).
- A **plan page whose `surface` names an authorable slot is a panel** in that slot. No plan schema
  change. It lowers to `ui/<page>.json` under the manifest's `ui[slot]`, with the slot in
  `requires.slots`. The checker refuses navigation, audience, and anything but lists, resource
  views and summaries on a panel; allows one panel per slot per feature; and refuses links to
  a panel. The panel links to the feature's pages for forms. A list link that binds nothing of
  a row ("Add equipment" with the job's id) shows once under the panel instead of on every row,
  so an empty panel still offers it.
- **Runtime rule 12** is relaxed: a slot tree may query a collection that has an access class, and
  link to a page of the same feature. It still refuses creates and action sequences.
  Management grants what a revision's panels use as well as its pages.
- A **turn may carry `place: { slot }`**. The relay accepts only one of the engine's `places` (the
  catalog's authorable slots). The tool brief then carries the place and the system prompt says
  to put the request on that slot. Briefs without a place are unchanged.
- **Preview in place covers panels**: the preview package lists them with their slot; the draft
  override maps slot to slug; `FeatureSlot` shows the draft panel under the ribbon in place of the
  feature's installed panel; and the host previews it live through the slot's classes and
  resource allowlist.

## Alternatives considered

- A new plan member (`panels: { slot: view }`). That would need a schema change, new operations
  and new review wording, for what a page on a slot surface already expresses.
- Letting the ADR-0012 record allowlist name tenant features. That allowlist is per feature id
  and per record id, so it cannot list a tenant's new feature's records about a job.

## Consequences

- A panel publish changes `manifest.ui`, which change facts leave unclassified. It therefore
  floors to provider review even under Recommended. The deriver says it once: `panel.added`
  (or `panel.removed`, `manifest.ui` for a change), with the slot it needs folded in. The tenant
  reads "Adds a panel to the sidebar of the job details page: this kind of change is reviewed
  before it goes live", the place taken from the contract's slot description (carried in the
  decision's inputs, so a replay says the same). A policy class that lets panels go live is a
  follow-up.
- A slot's `permissions` apply to every panel in it: the server SDK requires them to cover every
  action the slot allowlists, so they state every scope any panel there can use. The reference
  sidebar allowlists Installation Compliance's `jobs.recordInspection`, so it requires
  `inspections.write`, and a plan that adds a read-only panel there must request it too. Narrowing
  it would mean dropping that action from the slot (breaking the inspection panel) or weakening
  that rule, so Studio's changelog says why instead ("…, needed to show a panel in the sidebar of
  the job details page"). A read-only slot for tenant panels is the follow-up.
  **Amended (DF-8c, 2026-12-06):** both host SDKs dropped that rule. A slot's or page surface's
  allowlisted resources and actions must only be registered; each keeps its own permissions, which
  the installation grants and the runtime checks per panel or page (it withholds one that reads
  or calls something not granted). A surface's own `permissions` are what every panel or page
  there needs whatever it reads, and may be empty; the catalog requires permissions only of
  resources and actions. The reference sidebar still lists `inspections.write` (its contract is
  unchanged); a host that wants read-only panels there can now list none (the Console's slots,
  `custom.page` and `overview.main` do). Conformance: `contract.json`, "surfaces without
  permissions of their own allow resources and actions that need some".
- Forms in panels are not supported. Writing from a host page means linking to a feature page.

## Verification

- `packages/server-sdk/src/slot-access.test.ts`: lists through the class, `authorize` per request,
  tenant isolation, creates refused, unknown class refused, catalog offer.
- `packages/server-sdk/src/studio-preview-slot.test.ts` and `studio-place.test.ts`.
- `crates/runtime/tests/collection_pages.rs`: a slot tree with a query and an own-page link loads;
  unaccessed collections and foreign links are refused.
- `packages/authoring/src/plan/panels.test.ts` and `engine-place.test.ts`, plus three
  `place-*` evals.
- `packages/react-sdk/src/draft-slot.test.tsx`.
- `tests/e2e/src/studio-page-home.e2e.ts`: drafted here, previewed in place, published after
  review, listed per job.
