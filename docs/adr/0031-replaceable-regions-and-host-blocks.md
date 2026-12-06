# ADR-0031: Replaceable regions and host blocks

- **Status:** tentative (E6-x experiment done; productization is E6-p)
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
one choice below (where the layout lives) and is why this record stays tentative.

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
  and exclusive occupancy end to end on the real runtime (see the report).
- A region puts the runtime on the **critical path of the host's main content** (one signed call
  per page render, up to `runtimeTimeoutMs`, default 1 s, before the default renders when the
  runtime hangs). Slots never did. E6-p should skip the call via the installation index and keep
  the region timeout short.
- **Hiding is presentation, not withholding.** The page sends the default children with a
  replacement (the fallback for a render failure), so a hidden block's data is in the page
  payload, though not drawn. It is data the same user sees on the default page, so nothing new is
  exposed; but no one may use "hide" as an access control. E6-p may stream the fallback lazily if
  this matters.
- Feature panels in a region cannot style themselves as host cards (no title node); they render
  through the host's `Panel` adapter like sidebar panels. Acceptable; a `title` on panels is an
  E6-p or later option.
- The experimental exports (`@eachform/server/regions-experimental`,
  `@eachform/react/regions-experimental`) are not a stable API; E6-p replaces them.

## Verification

- `packages/server-sdk/src/regions-experimental.test.ts` (registration refusals, contract export,
  resolution for none/one/two occupants, withheld panel, outage, impostor, bad context, signed
  out, placed blocks only) and `packages/react-sdk/src/eachform-region.test.tsx` (layout render,
  every invalid case and a throwing block fall back to the default).
- `tests/e2e/src/regions.e2e.ts` on the real runtime and the built reference app: (a)–(f) as listed
  in the report. Result: see `docs/phase4/e6x-region-experiment.md`.
- Still unverified (E6-p): the layout in a signed artifact (protocol, build worker, runtime),
  publish-time exclusive occupancy, the policy floor, Studio's "Customize this page", the managed
  disable path (the experiment removed the local installation and reloaded the runtime).
