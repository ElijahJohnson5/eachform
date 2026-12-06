# ADR-0031: Replaceable regions and host blocks

- **Status:** accepted (E6-x experiment, then E6-p productization; see "What E6-p built")
- **Date:** 2026-12-05
- **Spec refs:** experience plan §11 (`docs/plans/adaptive-experience-plan.md`), §13, §14 (M5′);
  ADR-0007, ADR-0012, ADR-0015, ADR-0027, ADR-0028, ADR-0030; experiment report
  `docs/phase4/e6x-region-experiment.md`

## Context

Features so far only **add** to a host screen: panels in a slot, pages on a surface. The step
from add-ons to adaptive is letting a tenant **reshape** a host screen ("checklist first, my
equipment list beside it, hide the summary") while every piece of data, every permission and
every operation stays the host's. §11 asked for a time-boxed experiment before productizing:
one region on the reference app's job page, two or more host blocks, one trusted replacement,
another tenant unaffected, a denied actor, disable → default.

The experiment (E6-x) could not touch the protocol, the runtime or management. That shaped
one choice below (where the layout lives) and is why this record was tentative until E6-p built
the product version; "What E6-p built" records where it followed the decision and where it
changed it.

## Decision

Proceed **with changes** to the §11.1 sketch. E6-p builds on these points:

1. **A region is a slot.** It is registered and exported as an ordinary slot (same contract
   entry, same runtime serving, same host allowlists, record authorization and output checks).
   Its region metadata (mode, blocks, layouts) lives beside it. Nothing new crosses the runtime
   boundary to serve a region, and every slot guarantee already tested applies unchanged.
2. **A host block is a contract component.** The protocol already has a `components` catalog
   in the contract and `requires.components` in the manifest, checked by the runtime against
   versions. Blocks use it, so block names follow `componentName` (`jobChecklist`, not
   `job.checklist` as §11.1 sketched). A block's props are **exactly the region's context**
   (enforced at registration): a layout names a block and can never pass it props, so it can
   never widen what a block shows. The host renders the block with its own data and its own
   permission checks, re-resolving the context like the page does.
3. **Resolve on the server, render only placed blocks.** The host page resolves the region
   during its own server render (`experimentalResolveRegion`, like `resolvePage`), so a tenant
   without a replacement sees no loading state, no layout jump and no extra browser request,
   and hidden blocks are never rendered or read. The browser component (`EachformRegion`)
   re-checks the resolution and falls back to its children.
4. **The default is the closed state.** No occupant, two occupants, a placed panel the host
   withheld, a runtime outage, a bad context, an invalid layout, a placed block the host did
   not supply and any render failure inside the replacement all show the region's children:
   the host's own screen, not a feature grant. A placed feature panel has no error boundary of
   its own inside a region; the whole region gives way, so a screen never ends up with host
   blocks hidden and the feature's panel broken.
5. **Exclusive occupancy.** At most one replacement per region per tenant. At resolve time two
   occupants apply neither (logged `eachform.region.conflict`). E6-p must refuse the second at
   publish and install (management), so this stays a defensive path.
6. **E6-p shape** (what the experiment says to build):
   - **Protocol:** the layout must travel in the signed artifact. Recommended: the region's UI
     tree _is_ the layout: a ui-tree `hostBlock` node `{ type: 'hostBlock', block }` (no other
     members) plus a `columns` node (1–3 children side by side, stacked when narrow), allowed
     only in trees for slots the contract marks as regions; semantic check: every `hostBlock`
     is in `requires.components` and in the region's block list, each block at most once. One
     panel per feature per slot (the runtime's rule today) then gives exactly one layout per
     occupant. The contract's slot entry gains an optional `region: { modes: ['replace'],
     blocks: [...] }` so the runtime and checker know the allowed blocks. Rust and TS
     conformance fixtures for both.
   - **Renderer:** `hostBlock` renders the host's supplied element by name (server-rendered,
     only when placed); `columns` maps to a host-mappable `RegionRow` with a default, like every
     other component (§13).
   - **Server SDK:** `eachform.region()` and `eachform.block()` (today's experimental functions
     become methods); `resolveRegion` skips the runtime call when the signed installation index
     shows no occupant for the tenant (see risks).
   - **Plan, authoring, policy:** `regions: { "<region>": { layout } }` in the plan, lowered to
     the tree above; a `replaceRegion` PlanOp (and its inverse); change-facts class
     `region.replace` whose floor is **review** in every preset (a reshape changes what the whole
     team sees and can hide host controls); exclusive occupancy refused at publish.
   - **Studio:** "Customize this page" opens the drawer on the region with its blocks drawn as
     host-rendered placeholders in the preview; `draftOverride` has to learn regions (today it
     overrides pages only).
   - **Navigation profile (§11.2):** same principle: hiding is presentation, never
     authorization; entries still enforce access server-side.

## What E6-p built

Points 1–5 hold as written. Point 6 was built with these differences and details:

- **Protocol** (`ce7a2d8`): `hostBlock` and `columns` (1–3 cells; never the root, never
  nested) ui-tree nodes, valid only in a tree for a slot the contract declares
  `region: { modes: ['replace'], blocks }`; the root of a layout is a stack of rows, a row is a
  `columns` node or a single cell, a cell is a `hostBlock` or read-only feature content. Every
  placed block must be in `requires.components` and the region's list, at most once. Plans gain
  `regions: { "<region>": { layout: [{ cells: [{ block } | { view }] }], views? } }`; the
  manifest's `ui[<region>]` points at `regions/<kebab>.json`. The capability catalog marks a
  region slot and its blocks (`places` edges, labels), and change facts gain `region.replace`
  (added / changed / removed, rows and hidden blocks by label). Rust and TS fixtures for each.
- **Signing and serving** (`656f136`): the layout is the region's UI tree inside the signed,
  digest-bound artifact; nothing about a layout lives in the host. The runtime refuses at load
  a layout outside a region, a block the region does not offer or the manifest does not require,
  and a second feature laying out the same region for one tenant (the snapshot does not load;
  the page shows the default meanwhile). A layout may read the feature's own records through
  the region's access classes, like a page; it never writes.
- **Occupancy** (`41972ef`): management refuses a second layout of a region for a tenant at
  install, rollback, Studio publish (binding) and Studio restore, with `region_occupied` and a
  plain message naming the customization that holds the page. Only enabled installations count
  (ADR-0042, superseding "disabled installations count"): turning a layout off frees the page,
  and turning it on again re-checks and is refused, by name, while another layout holds it.
- **Latency and skip** (`4658a02`): `eachform.region()` / `eachform.block()` /
  `eachform.resolveRegion()` replace the experimental exports, which are gone. When the signed
  installation index proves the tenant has no UI in the region, the runtime is not asked; the
  index now lists each tenant's UI slots for that. Otherwise the call has the region's own
  timeout (default 450 ms, 100–5000). Anything other than one clean layout is the host default.
- **Hiding**: non-admins get only the placed blocks (`regionBlocks(resolution, cards)`), so a
  hidden card is neither rendered nor sent. Admins get every card, so a Studio draft can place
  any of them in place. Hiding is still presentation: the same people see the same data
  wherever the host shows it, and nothing treats it as access control.
- **Renderer** (`8fe428c`, `5048770`, `8a9ad3d`): `columns` maps to a host-mappable `Columns`
  component (not `RegionRow`). Feature content in a cell sits in the host's `Panel`, so it looks
  like the host's cards. Each cell of a layout carries `data-region-cell` (`block:<name>` or
  `content`) on a `display: contents` wrapper, for host styles and tests; the default is
  unmarked.
- **Authoring and policy** (`1d49acd`, `053a664`, `367ae8e`, `06f409c`): `replaceRegion` (set,
  change or remove a region's layout; its inverse restores the previous one), the region outline
  Studio's editor needs, the changelog line ("Rearranges the job page: checklist first,
  equipment beside it, summary hidden"), tool docs and seven evals. `region.replace` is
  reviewed under every preset.
- **Studio** (`2da55af`): "Rearrange this job page" on the page-aware Home that Customize opens
  on a page with a region (`<StudioLauncher region="job.details.main">`, route `rearrange`; the
  separate "Rearrange this page" launcher of the first cut was folded into it when Home became
  page-aware). Replaceable regions are not offered as places for a panel ("Add something
  here", ADR-0040; `plan.panel.region`), and a layout alone can be a new customization's first
  draft. It asks which
  customization keeps the layout (remembered), then opens the Editor with a Layout tab: a page
  map with drag and keyboard moves, hide and show, "Beside the card above" / "Own row", the
  organization's lists to place beside a card, 1–3 columns, and the chat beside it.
  `draftOverride` learned regions: the host page previews the draft layout in place with the
  organization's data, and an unsaved arrangement too.
- **Console** (`9136b98`): the review shows "How the page changes", a sentence and a sketch
  built from the stored `region.replace` facts.
- **Navigation profile (§11.2)**: not built (out of scope for E6-p).

## Follow-ups (`wp/e6-region-followups`)

- **A layout and guards in one plan.** E6-p refused it (`plan.region.with_guards`), blaming the
  compiled build for not carrying region trees. The build carries whatever the manifest template
  names; the guard lowering dropped the layout before the build saw it. A plan with only a
  layout and guards never ran the page lowering (it ran for pages or collections), the mixed
  template always wrote `ui: {}`, and the build worker's template accepted `ui` trees only under
  `ui/`. Now the guard lowering lowers layouts with the rest of the declarative part and names
  each `ui` tree by path, the worker pins `regions/<name>.json` beside the compiled guard, and
  the runtime (unchanged: it already loaded a feature with both) serves the layout and runs the
  guard. Plans without a layout keep their bytes (pinned source digests). The check code is gone.
  Studio still cannot author guards (`authoring.guards_unavailable`), so this is the provider's
  path (`eachform plan build`, push, build, approve, install); there is no authoring eval for it.
- **Refusals name features as people see them.** The one-layout refusal printed the other
  feature's id ("equipment-management"). It now uses the name Studio Home and the Console show
  (the organization's name for its own feature, else one made from the provider's id: "Equipment
  management"), says when the feature comes from the provider, and tells each reader what they
  can do: a tenant admin changes the layout in that feature or gives the page its usual layout
  there; the provider installs a version without that layout. The same naming now applies to
  Studio's other refusals that named a feature (stale base, base missing or mismatched, pins
  changed, not installed). The runtime's own refusal of a second occupant still uses ids: it is
  an operator log line, and management refuses first.

## Alternatives considered

- **Client-fetched region (`<EachformRegion name context>` loading like `FeatureSlot`).** Rejected:
  every tenant, including those with no replacement, would wait for a round trip before seeing the
  page's main content, or see the default and then a jump to the replacement. Server resolution
  costs one runtime call during the page render instead (bounded by the runtime timeout).
- **Layout as a separate document outside the tree** (what the experiment did, as host-side
  trusted fixtures keyed by feature id). Good enough to prove the renderer, data and lifecycle
  questions; wrong for the product, because the layout must be signed, digest-bound and authored.
- **Blocks with props from the tree.** Rejected: a layout could then ask a block for another job,
  another customer or a wider view. Blocks take exactly the region context, re-resolved by the
  host.
- **Per-panel error boundaries inside a region** (slot behavior). Rejected for regions: a broken
  feature panel next to hidden host blocks degrades the screen; falling back to the whole default
  is safer.
- **New protocol primitive "region" separate from slots.** Rejected: duplicates the slot
  machinery and its tests for no gain.

## Consequences

- Reshaping a host screen is feasible with the host keeping data, permissions and operations: the
  experiment proved replacement, tenant isolation, a denied actor, disable and outage fallback,
  and exclusive occupancy end to end on the real runtime (see the report), and E6-p proved the
  same for a layout a tenant admin authored in Studio, reviewed and published.
- A region puts the runtime on the **critical path of the host's main content** (one signed call
  per page render). Slots never did. E6-p skips the call when the signed installation index shows
  no layout for the tenant, and bounds it at 450 ms otherwise.
- **Hiding is presentation, not withholding.** In the experiment the page sent the default
  children with a replacement. E6-p sends non-admins only the placed blocks, but an admin's page
  (for Studio's in-place preview) carries every card, and the same user sees the same data
  elsewhere: no one may use "hide" as an access control.
- Feature content in a region has no title node of its own; the reference app's region `Panel`
  styles a leading strong line like its cards' titles, but it is not a heading for a screen
  reader. A panel `title` remains a later option.
- The experimental exports (`@eachform/server/regions-experimental`,
  `@eachform/react/regions-experimental`) are removed.

## Verification

- Protocol: `crates/protocol/tests/change_facts_regions.rs` and the region fixtures under
  `protocol/fixtures/{valid,invalid}/` (ui-tree, contract-bundle, feature-plan,
  capability-catalog, installation-index), run by the Rust and TS conformance suites.
- Runtime: `crates/runtime/tests/regions.rs` (a layout loads and resolves with its query;
  unsafe or misplaced layouts are refused; one layout per region per tenant).
- Server and React SDKs: `packages/server-sdk/src/region.test.ts`, `region-index.test.ts`,
  `studio-preview-region.test.ts`; `packages/react-sdk/src/eachform-region.test.tsx`.
- Authoring and Studio: `packages/authoring/src/ops/apply-regions.test.ts`,
  `outline-regions.test.ts`, `plan/region-plans.test.ts`, the region evals;
  `packages/studio/src/region-arrange.test.ts`, `region-editor.test.tsx`.
- Layout and guards: `packages/authoring/src/plan/region-guard-plans.test.ts`,
  `packages/cli/src/plan/reference-builds.test.ts`, `crates/build-worker/src/template.rs` (unit)
  and `crates/build-worker/tests/region_guards.rs` (Docker), `crates/runtime/tests/regions.rs`,
  and `tests/e2e/src/studio-region-guards.e2e.ts` (managed stack: one plan built with the CLI,
  the layout shown and the guard enforced; the refusal by name in the CLI, the Console's install
  and rollback, and Studio's History).
- Management: `apps/management/tests/region_occupancy.rs`, and
  `resources/js/components/review/region-layout.test.tsx`.
- End to end: `tests/e2e/src/regions.e2e.ts` (layouts built from plans, on the real runtime:
  tenant isolation, a denied actor, uninstall and outage fallback, two layouts refused) and
  `tests/e2e/src/studio-regions.e2e.ts` (managed stack: Studio's region editor and chat,
  in-place preview, review in the Console, publish, another tenant, a denied actor, a second
  layout refused at publish, disable).
