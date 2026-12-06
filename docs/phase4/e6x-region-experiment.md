# E6-x: region feasibility experiment

Date: 2026-12-05. Branch `wp/e6-region-experiment` (from `main` at `503d989`). Plan:
`docs/plans/adaptive-experience-plan.md` §11.3 step 1. Decision: ADR-0031 (tentative).

**Question.** Can a tenant reshape a host screen, not just add to it, while data, permissions
and operations stay the host's?

**Verdict: yes, proceed with changes.** On the real runtime and the built reference app, one
tenant's replacement reorders and hides the job page's own cards and places its own panel
beside them. Another tenant is unaffected, a forbidden actor gets nothing, uninstalling or an
outage restores the default, and two replacements apply neither. What did not hold: the layout
cannot travel in the signed artifact without protocol work, so the experiment keeps it as a
host-side trusted fixture. Server resolution also puts the runtime on the critical path of the
page's main content, and "hide" is presentation only. E6-p has to address all three (see below).

## What was built

| Piece                                                                                                       | What                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@eachform/server/regions-experimental` (`packages/server-sdk/src/region-*.ts`)                             | `experimentalBlock` registers a host block as a **contract component** whose props must equal the region context. `experimentalRegion` registers the region as an **ordinary slot** plus SDK-side blocks and trusted layouts keyed by occupying feature. `experimentalResolveRegion` resolves the region during the page's server render. `regionBlocks` keeps only the placed block elements |
| `@eachform/react/regions-experimental` (`packages/react-sdk/src/eachform-region.tsx`, `validate-region.ts`) | `EachformRegion`: checks the resolution again in the browser, renders rows of host blocks and the feature's panel through host-mappable `Row`/`Cell` adapters, and falls back to its children for anything else                                                                                                                                                                               |
| Reference app                                                                                               | `src/server/eachform-regions.ts` (region `job.details.main`, blocks `jobSummary`, `jobPhotos`, `jobChecklist`, two trusted layouts). `app/(app)/jobs/[id]/blocks.tsx`: the page's three cards as blocks that take only `{ jobId }` and re-resolve the job for the signed-in user. `src/ui/eachform-region.tsx`: FieldOps rows and cells. Contract and catalog re-exported, plans re-pinned    |
| E2E                                                                                                         | `tests/e2e/src/regions.e2e.ts` with its own runtime process and `next start` (`src/regions/stack.ts`) and two UI-only fixture bundles (`src/regions/fixture.ts`: `job-workbench` with an "Equipment on site" record form, `photo-review`)                                                                                                                                                     |

### API sketch (as built)

```ts
// Server (host)
experimentalBlock(eachform, 'jobChecklist', { version: '1.0.0', description, props: JobRef });
experimentalRegion(eachform, 'job.details.main', {
  version: '1.0.0', description, context: JobRef, modes: ['replace'],
  blocks: ['jobSummary', 'jobPhotos', 'jobChecklist'],
  permissions: ['jobs.read'], resources: ['jobs.get'],
  records: { authorize: ({ host, id, access }) => canAccessJobEvidence(host, id, access),
             collections: { 'job-workbench': ['kit'] } },
  replacements: {            // trusted fixtures, by occupying feature (E6-p: in the artifact)
    'job-workbench': { rows: [
      { cells: [{ block: 'jobChecklist' }, { panel: 'equipment' }] },
      { cells: [{ block: 'jobPhotos' }] },
    ] },
  },
});

// Page (server component)
const region = await experimentalResolveRegion(eachform, trustedContextFor(actor), {
  region: 'job.details.main', context: { jobId },
});
<EachformRegion name="job.details.main" context={{ jobId }} resolution={region}
  blocks={regionBlocks(region, { jobSummary: <JobSummaryBlock jobId={jobId} />, … })}
  components={fieldOpsComponents} regionComponents={fieldOpsRegionComponents}>
  <JobSummaryBlock jobId={jobId} /> <JobPhotosBlock jobId={jobId} /> <JobChecklistBlock jobId={jobId} />
</EachformRegion>
```

Changes to the §11.1 sketch:

- **Block names are component names** (`jobChecklist`, not `job.checklist`). The protocol already
  has contract `components` (`componentName`, no dots) and manifest `requires.components`, which the
  runtime checks against contract versions. The fixture manifests require the blocks their layout
  places, and the runtime accepted them.
- **Blocks take exactly the region context.** The SDK refuses a block whose props schema differs.
  A layout cell is `{ block }` or `{ panel }` and nothing else, so it can never pass a block
  props.
- **Server-resolved, not client-fetched.** `<EachformRegion name context>` loading like
  `FeatureSlot` would make every tenant wait for a round trip, or see the default jump to the
  replacement. The page resolves the region the way custom pages resolve (`resolvePage`).
- **One panel per occupant.** The runtime serves one tree per feature per slot (`ui` maps slot to
  file, panel id = file name). So a layout places at most one feature panel. That fits E6-p's
  recommended shape, where the panel tree _is_ the layout.

## How each property was proven

`tests/e2e/src/regions.e2e.ts`, real runtime binary, built reference app, Chromium, own database
`fieldservice_e6x_test`. The runtime config is rewritten and reloaded with SIGHUP per test.

| #   | Property                                       | Proof                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a   | The replacing tenant sees the reshaped region  | With `job-workbench` installed for tenant-a, the cells are `block:jobChecklist`, `panel:equipment`, `block:jobPhotos` (desktop and 390 px), and the main column's titles are `Inspection`, `Photos (3)`, with no "Scheduled for". The feature's form saves through the region (a slot submit with the host's record rule) and reloads with the saved values. The host's own "Approve job" server action in the reshaped card commits                                                                                                                                        |
| b   | Another tenant is unaffected                   | tenant-b's supervisor gets no region cells, the default titles and no feature panel, while tenant-a's replacement is installed                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| c   | A denied actor gets no data                    | A technician not assigned to the job (`tech2@acme.test`) gets the host's 404, with neither the customer name nor the panel in the HTML. Posting straight to the slot route for `job.details.main` returns `{ "panels": [] }`: the runtime serves the panel, and the host drops it (`jobs.get` `authorize` and the record rule both refuse). The assigned technician gets the reshape with the host's technician limits (no "Verify photo", no "Approve job", "Mark checklist complete" present). Unit test: a withheld placed panel → default (`withheld`)                  |
| d   | Disable → default restored                     | Removing the installation (config reload) turns the reshaped page back into the default on the next load. The shared stack's app pointed at a dead runtime renders the default. Unit tests: runtime 503, an unsigned (impostor) answer → `unavailable` with a diagnostic id. Browser: every invalid resolution, a block the host did not supply and a block that throws while rendering → children (`eachform-region.test.tsx`)                                                                                                                                             |
| e   | Exclusive occupancy                            | With `job-workbench` and `photo-review` both installed for tenant-a: neither applies, and the default renders (`eachform.region.conflict` warning with both feature ids, unit test). With only `photo-review` installed, its layout applies (`block:jobPhotos`, `block:jobSummary`)                                                                                                                                                                                                                                                                                         |
| f   | No host data leaves the host beyond the blocks | The browser only talks to the app. The region needs no browser request; the only Eachform request is the feature's own submit. The region's slot answer holds the `feature` and `jobs.get` output (counts and flags), never the customer, address or technician email. The runtime receives only `{ jobId }` and the trusted identity (unit test). Hidden blocks are never rendered as placed blocks (`regionBlocks`). **But** the page's payload carries the default children as the fallback, so the hidden card's data is in it, though not drawn (asserted, documented) |

### Commands and results

```sh
E2E_APP_DATABASE=fieldservice_e6x_test mise run e2e:app-db           # once: CREATE DATABASE
CARGO_BUILD_JOBS=6 cargo build -q -p eachform-runtime --bin eachform-runtime --locked
mise run ts:refapp && mise run refapp:runtime-config
# e2e against the worktree's own database (the e2e task hard-codes fieldservice_test):
DATABASE_URL="postgres://fieldservice_test:…@127.0.0.1:$POSTGRES_PORT/fieldservice_e6x_test?sslmode=verify-full&sslrootcert=$PGSSLROOTCERT" \
  E2E_REGION_SHOTS=<dir> pnpm -C tests/e2e exec vitest run src/regions.e2e.ts
```

| What                                                                          | Result                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vitest run src/regions.e2e.ts`                                               | 1 file, 6 tests passed (11.9 s)                                                                                                                                                                                                                                                                                                                                                                                                   |
| Whole local e2e suite (`vitest run`, same database)                           | 11 files: 82 passed, 1 failed. The failure is `issues.e2e.ts` "rejects invalid issues with 422 and stores nothing": it expects 400 for a 501-character field, but E5 raised the protocol's field bound to 10,000 (`submit-request.schema.json`), so it gets a 422. This was already stale on `main`. The job-page specs (`browser`, `checklist`, `slots`, `outage`, `completion`) pass with the page now drawn through the region |
| `regions-experimental.test.ts` (server), `eachform-region.test.tsx` (browser) | 12 and 15 tests passed                                                                                                                                                                                                                                                                                                                                                                                                            |
| `mise run check`                                                              | passes (exit 0): TS 212 files, 4931 tests passed (109 skipped); Rust 433 passed (12 skipped), protocol features 107 passed                                                                                                                                                                                                                                                                                                        |
| `E2E_APP_DATABASE=fieldservice_e6x_test mise run e2e:managed -- src/studio`   | 13 files, 84 tests passed (shared renderer and server code touched: `PanelTree` export, `resolveSlot` signal parameter, server state accessor, and the job page)                                                                                                                                                                                                                                                                  |

Screenshots (reviewed): `before/desktop-default.png`, `before/phone-default.png`,
`after/desktop-reshaped.png`, `after/desktop-reshaped-saved.png`, `after/phone-reshaped.png`,
`after/desktop-other-tenant.png`, `after/desktop-disabled-default.png` (not committed; scratch).

## What held

- **The slot pipeline carries a region unchanged.** Allowlists, record authorization, output
  schemas, signed calls, the submit route and refreshed panels all worked in a region with no
  change to them.
- **Host blocks keep host authority.** Blocks re-resolve the job from `{ jobId }` with the host's
  rule and keep their own permission gates, such as photo verification for approvers only, and
  their own server actions. A layout cannot pass them props.
- **The installation lifecycle decides who gets a reshape.** Install, uninstall and a second
  occupant all behave through the runtime's ordinary per-tenant installations.
- **Fallback to the default is easy to make total.** Every failure path is the host's own screen.
  There is no loading state and no layout jump for tenants without a replacement.
- **It looks native.** Rows and cells are host adapters. Cards become size containers, so the
  inspection card lays itself out for a half-width cell, and side-by-side cards share one height.

## What didn't (or isn't proven)

- **The layout is not in the signed artifact.** The protocol has no node or manifest section for
  it (ui-tree and manifest are strict, in Rust and TS). The experiment keys trusted layouts by
  feature id in host code. This is the main E6-p work.
- **The runtime is on the critical path of the main content.** Each job page render makes one
  signed `resolve-slot` call before the main column can render. With a hung runtime, that waits
  up to `runtimeTimeoutMs` (1 s by default). A refused connection, as in the e2e, is immediate.
  Slots never blocked the page.
- **Hiding is presentation, not withholding.** The default children are in the payload for the
  render-failure fallback. Nothing new reaches the user (it is the same user's default page). But
  "hide" must never be sold or used as access control (same principle as §11.2 navigation).
- **Feature panels cannot wear the host's card title style.** There is no title node; the panel's
  first text is bold sentence case, while host cards use small upper-case titles. Visible in the
  screenshots; minor.
- **Exclusive occupancy is only defensive.** Two occupants are detected at resolve time.
  Refusing the second at publish and install is management work (E6-p).
- **Not exercised:** the managed disable path (snapshot `disabled` rather than a removed local
  installation), Studio, plans, policy.

## What E6-p needs

1. **Protocol:** ui-tree `hostBlock` (`{ type, block }` only) and `columns` (1–3 children) nodes,
   allowed only in trees for slots the contract marks as regions. The contract slot gains an
   optional `region: { modes: ['replace'], blocks: [...] }`. Semantic checks: each `hostBlock` is
   in `requires.components` and in the region's blocks, at most once. Rust types, TS types and
   conformance fixtures. The build worker and runtime then serve the layout like any tree (one
   panel per occupant: the tree is the layout).
2. **SDK:** `eachform.region()` and `eachform.block()` as methods. `resolveRegion` skips the
   runtime call when the signed installation index shows no occupant for the tenant, plus a short
   region-specific timeout. The renderer handles `hostBlock` and maps `columns` to a host
   `RegionRow` with a default. `doctor` checks that every block has a host element.
3. **Plan and authoring:** `regions: { "<region>": { layout } }`, deterministic lowering to the
   tree, a `replaceRegion` PlanOp with its inverse, changelog strings and at least 5 evals.
4. **Policy and management:** change-facts class `region.replace`, floor **review** in every
   preset (a reshape changes what the whole team sees and can hide host controls). Exclusive
   occupancy refused at publish and install, with a clear conflict message.
5. **Studio:** "Customize this page" opens the drawer on the region with the blocks drawn as
   host-rendered placeholders. `draftOverride` learns regions (ADR-0030: it overrides pages only).
6. **Navigation profile** (§11.2), on the same "presentation, not authorization" rule.

**Cost estimate for E6-p:** 9–13 engineer-days, above the plan's 5–8:

| Part                 | Days  |
| -------------------- | ----- |
| Protocol and runtime | 2–3   |
| SDK and renderer     | 1–1.5 |
| Plan and authoring   | 1.5–2 |
| Policy and occupancy | 1.5–2 |
| Studio               | 2–3   |
| Navigation profile   | 2–3   |

Recommendation: ship regions first (about 7–10 days) and the navigation profile as its own
package.

## Open risks

- **Runtime latency on the main content** (above). This is the first Eachform call that blocks a
  host screen's primary content for every tenant.
- **Default payload.** If a host ever puts something in a block that the default would not show
  to that user, hiding it does not protect it. Blocks must stay exactly the default's cards.
- **Block granularity.** The host decides what a block is. Blocks that are too coarse make
  reshapes trivial; blocks that are too fine make layouts brittle. Three cards was right for this
  page. A real host needs guidance.
- **Layout breadth.** Rows of 1–3 equal cells covered the case. Spans and other proportions are
  untested, and adding them will tempt vocabulary creep (§17).
- **Studio preview of host blocks.** Drawing real host blocks inside the drawer preview means the
  host renders blocks for a draft. This is safe (same user, same rules) but not yet designed.
