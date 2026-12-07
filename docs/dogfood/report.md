# Dogfooding the Console: the DF-9 report

**Plan:** `docs/plans/console-dogfood-plan.md` §3 and §7 · **Decision:** ADR-0044 · **Before:**
`console-host.md` (DF-7), `console-studio.md` (DF-8) · **Test:**
`tests/e2e/src/console-dogfood.e2e.ts` (`vitest.console.config.ts`; requested as
`mise run e2e:console`).

An organization that uses the Console customized the Console from its own UI, end to end, in
Chromium, on the scripted model. Every turn goes through `eachform authoring serve`, and every
provider step goes through the real CLI or the Console. The test writes nothing into the control
plane's tables except Birch's organization row, because organizations have no sign-up (rough
edge 8).

## The cast

| Who                                                      | In the test                                                                                                            |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Northwind** (the seed's `acme`, "Acme Field Software") | An organization using the Console. Its owner customizes. It is also the provider of its own `fieldservice` app         |
| **Eachform**, the provider of the `console` app          | `console:setup --studio` for `operator@eachform.test`. The operator makes a CLI token on the Console's CLI tokens page |
| **Birch Outfitters**                                     | A second organization using the Console. It must see no change throughout                                              |

The stack is the one `mise run console:dev` starts: management with the Console's features and
Studio on, its workers, the Console's runtime, the engine on the scripted model, and the build
worker. It runs on its own ports (8393, 7393, 8893), control database
(`eachform_control_e2e_console_dogfood`) and storage role, and the test drops all of them at the
end. The model's turns are in `apps/management/eachform/studio/console-dogfood.script.json`.
Eachform's guard is `tests/e2e/fixtures/console-release-guard/`, with its suite next to it.

## Results, step by step

All five steps passed in two consecutive runs on 2026-12-07. Each run took about 57 s, including
the stack's start.

**1. The cast. Pass.** Northwind offers Equipment Management to its own tenants. Two of them ask
for it through Studio's control-plane API (broker exchange, preview, publication), so two requests
wait in Northwind's Reviews. The operator's CLI token comes from the UI. The Console's policy is
**Recommended**.

**2. A release checklist, live under Recommended. Pass.** On the Equipment management feature
page, Northwind's owner clicks **Customize** and asks for "a release checklist for our
applications: QA sign-off, docs updated, support briefed". Studio drafts a record type and two
pages. The **Preview** tab shows them on Northwind's real data. **Publish** (outlook _permit_)
makes the feature **Live for your team** with no review. "Release checklist" appears in
Northwind's menu. Ticking an application's checklist writes one record through the storage role
(`eachform.feature_storage`) and one `console.feature_submit.written` audit event. Birch has no
menu entry, and the page answers `404` for Birch.

**3. A guard that needs Eachform's review. Pass.** Northwind asks Studio: "Before anyone approves a
publication, the release checklist must be complete." Studio refuses in plain words ("Studio can’t
add rules that block an action in the app yet… Ask your provider…"). Eachform then works through
its CLI. It pushes its `publication.approve` suite. It ships the release guard, and the build
produces the evidence. It offers the guard as a template. Northwind uses the template in the
drawer, and Studio shows **Waiting for Eachform review**. The operator opens the request in the
Console's **Reviews**. The page says "Your tests passed for the publication.approve guard", and the
operator approves. Studio shows **Publishing** until the operator reports the guard rollout by
hand, then **Live**.

**4. The guard refuses Northwind's approval. Pass.** Northwind approves tenant-b's request on its
review page. The page says **Not approved. Complete the release checklist first.** The API answers
`422 guard_denied` with the same message. While the guard is live, Northwind turns its checklist
off and on again in Studio (D4).

**5. Break-glass. Pass.** Management restarts with `EACHFORM_CONSOLE_FEATURES=off`:

- The feature page has no **Customize**, and the menu has no "Release checklist".
- The checklist page answers `404`.
- tenant-a's request is approved, because no guard runs.
- `console.features.off` is audited, and the log says features are off.

Management restarts with features on:

- The checklist is back, and `console.features.on` is audited.
- Approvals are guarded again (`422`).
- Northwind disables and enables Equipment Management for tenant-a (D4, unguarded).
- The operator turns the guard off for Northwind with `eachform disable` (the kill switch), and
  tenant-b's approval goes through.

`apps/management/tests/console_features_off.rs` covers D7: features are off by default, a
half-configured "on" stops at startup, and `off` is logged and audited. This test does not repeat
it.

**What the story could not show.** The plan's step "refused until the checklist is ticked, then
succeeds" is not possible today, because the guard cannot read the checklist (rough edge 1).
Eachform's guard refuses every major release (`x.0.0`) and says why. The test shows "then succeeds"
by turning the guard off instead. Also, the checklist is a page in the menu, not a panel in the
feature page's sidebar (rough edge 3).

## Timings

From the test's `timings.json`, scripted model, one quiet WSL2 machine, two runs:

| From → to                                                                                          | Run 1 | Run 2 |
| -------------------------------------------------------------------------------------------------- | ----- | ----- |
| Prompt → preview (Start pressed, first draft, Preview tab rendered)                                | 1.1 s | 1.1 s |
| Prompt → live (to the end of Publish: checked build, policy outlook, tenant build, activation)     | 8.7 s | 6.7 s |
| Guard review → live (operator approves, new runtime generation, rollout report, Studio shows Live) | 6.6 s | 5.9 s |
| Stack up (database, migrations, seed, `console:setup`, six processes)                              | 9.8 s | 9.4 s |

These numbers leave out the model's own time, because the adapter is scripted. Guard review → live
includes the operator's manual rollout report. The test sends it at once; a person sends it
whenever they remember to.

## Rough edges, most important first

1. **A guard cannot see the organization's own records.** `publication.approve`'s input is the
   review (app, environment, tenant, feature, version), and guard rules read only their input
   (ADR-0022). The checklist lives in the organization's own records. So no guard, authored or
   provider-built, can enforce "until the checklist is ticked". This is the core of the story, and
   it does not hold. Two options: a hook could name resources a guard may read, which the host
   evaluates before the guard inside the same transaction. Or the host could add facts from the
   tenant's own feature records to the input. Either needs an ADR.
2. **Studio cannot build guards, and its refusal leaves an empty draft behind.** The refusal is
   clear and keeps the draft unchanged. But the request opened a conversation on the live
   checklist, so Home then shows "You have a draft in progress" for a draft with no changes. The
   refusal also says "your provider" instead of naming Eachform, because the engine has no provider
   name.
3. **The feature page's sidebar is not authorable.** `feature.details.sidebar` has no access
   classes, so authoring cannot plan a panel there. Slot panels also floor to provider review, even
   under Recommended (ADR-0040). So the checklist is two pages reached from the menu, not next to
   the feature it is about. Adding an `app-records` access class to the slot is a small change (the
   Console contract, then `eachform check --write`). Whether such a panel should then go live under
   Recommended is the policy question.
4. **Nothing reports the Console's guard rollout.** The Console has no guard fleet. After the
   operator approves, Studio says **Publishing** and the review says **Deploying**. They stay that
   way until someone runs `eachform guard-rollout report` with the runtime's generation and the
   artifact digest, which that person has to look up. The Console is the host that runs the hook,
   so it should report its own rollout, as the reference app's fleet does.
5. **The organization cannot turn off a provider's guard.** Northwind installed Eachform's guard
   from a template, so the guard is a provider feature. Studio shows no **Turn off** for it
   (ADR-0043). Only Eachform's `eachform disable` lets Northwind approve again. For a rule the
   organization chose for itself, the provider is the wrong owner of that switch.
6. **The refusal leaves the user with no next step.** "Not approved. Complete the release checklist
   first." is plain. But the review page neither links to the checklist nor says which feature
   refused.
7. **A template offered without `--catalog-digest` cannot be classified.** Its review says
   "Eachform couldn't work out what it changes: the capability catalog it was planned with isn't
   registered here", and the change floors to review. The CLI could default to the environment's
   active catalog.
8. **Smaller.**
   - Organizations have no sign-up or creation path. Birch is a row the test writes, copying the
     seed's rows.
   - `eachform suites push` refuses `--env`, while `ship` and `templates offer` need it.
   - The checklist's booleans list as `true`, not as ticks or Yes/No.
   - When the organization already has features, Home's prompt edits one of them ("In: Release
     checklist"). Starting a new feature is behind **Describe what you need**, further down.

## Bugs

DF-9 fixed nothing in product code. The story found product gaps (above), not defects: the
Console, the CLI and Studio each did what they claim to do.

## Laravel Rust

No new framework gap. The whole break-glass is restarting management with a different
`EACHFORM_CONSOLE_FEATURES`, which takes about a second. `docs/phase3/management.md` notes that
DF-9 added nothing to its gap list.
