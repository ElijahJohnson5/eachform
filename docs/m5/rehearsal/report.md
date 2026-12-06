# M5′ rehearsal report (scripted model)

Generated 2026-12-06T04:08:13.154Z from the control plane's records by the M5′ recorder (`tests/e2e/src/m5/recorder.ts`). Freeze: `docs/m5/rehearsal/freeze.md`. Model: scripted.

## §14 metrics

| Metric                                          | Target    | Result                                                                                          |
| ----------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------- |
| First prompt → usable preview                   | ≤ 60 s    | pass                                                                                            |
| First prompt → live (in policy)                 | ≤ 15 min  | pass                                                                                            |
| Provider human actions for in-policy changes    | 0         | 0 (pass)                                                                                        |
| Host code, policy or engine changes per feature | 0         | 0 (pass)                                                                                        |
| Admin turns per feature                         | recorded  | Equipment: 3; Customer issues: 2; Job quality: 1; Crew workspace: 1; Installation compliance: 2 |
| Held-out request expressible                    | pass/fail | not recorded                                                                                    |

## Per feature

| Feature                 | Prompt → preview | Prompt → live | Admin turns | Provider actions (in policy) | Review actions | Host/policy/engine changes | Policy outcomes                                                                          |
| ----------------------- | ---------------- | ------------- | ----------- | ---------------------------- | -------------- | -------------------------- | ---------------------------------------------------------------------------------------- |
| Equipment               | 0.1 s (pass)     | 7.8 s (pass)  | 3           | 0                            | 0              | 0                          | publish 1.0.0: permit (policy); publish 1.1.0: permit (policy); restore: permit (policy) |
| Customer issues         | 0.1 s (pass)     | 5.6 s (pass)  | 2           | 0                            | 3              | 0                          | publish 1.0.0: permit (policy); publish 1.1.0: review (approved by owner@acme.test)      |
| Job quality             | 0.1 s (pass)     | 6.6 s (pass)  | 1           | 0                            | 0              | 0                          | publish 1.0.0: permit (policy)                                                           |
| Crew workspace          | 0.1 s (pass)     | 5.7 s (pass)  | 1           | 0                            | 0              | 0                          | publish 1.0.0: permit (policy)                                                           |
| Installation compliance | 0.1 s (pass)     | 7.6 s (pass)  | 2           | 0                            | 3              | 0                          | publish 1.0.0: review (approved by owner@acme.test)                                      |

"Prompt → live" for a feature that needed review includes the time it waited for the provider.

## Recorded cases

- **Rollback**: Equipment restore: permit (policy) at 2026-12-06T04:08:06.635Z.
- **Routed to review**: Customer issues publish 1.1.0: review (approved by owner@acme.test) — rules default; request `01a24989-6eb9-727f-9ee6-a1af97cf92cb`.
- **Routed to review**: Installation compliance publish 1.0.0: review (approved by owner@acme.test) — rules new-features-and-pages, audience-within-surface, presentation, own-data, authorable-reads; request `01a24989-4a92-7bd7-8f2e-bf88c75309ee`.
- **Refused by Studio**: Equipment at 2026-12-06T04:08:07.153Z: asked “Every piece of equipment must have an asset tag from now on.”; Studio: “Equipment you already recorded has no asset tag, so the tag can’t become required on saved records. I can add an optional asset tag to the form instead.”
- **Refused by Studio**: Installation compliance at 2026-12-06T04:07:58.191Z: asked “Block completing commercial jobs without the checklist and three verified photos.”; Studio: “Studio can’t add rules that block an action in the app yet. Your draft is unchanged. Ask FieldOps to add this rule for you, or ask Studio for a page or a list that tracks it instead.”

## Provider actions

Provider person actions not tied to a tenant feature (expected: the reshape fixture install and disable):

- 2026-12-06T04:08:07.547Z installation.created on installation `01a24989-a676-726a-94cf-59032e9d5c68` by user_token 3:01a24988-80bc-765a-89f7-10829b6b782c
- 2026-12-06T04:08:09.585Z installation.disabled on installation `01a24989-a676-726a-94cf-59032e9d5c68` by user_token 3:01a24988-80bc-765a-89f7-10829b6b782c

## Frozen host, policy and engine

- Every frozen part matches the freeze manifest at report time.
- No publish policy revision after the freeze.
- No contract activation or catalog registration after the freeze.

## Held-out request

No request was sealed (`docs/m5/sealed/held-out.seal.json` is missing).

## Evidence

- Equipment (`studio-tenant-01a24988b26e768688e53c9876da8585`): first prompt 2026-12-06T04:07:05.075Z, first draft 2026-12-06T04:07:05.223Z, live 2026-12-06T04:07:12.864Z; 2 conversation(s), 1 turn(s) without a draft, 0 failed turn(s).
- Customer issues (`studio-tenant-01a24988dd7377b0926ea7c619d2d808`): first prompt 2026-12-06T04:07:16.086Z, first draft 2026-12-06T04:07:16.207Z, live 2026-12-06T04:07:21.671Z; 2 conversation(s), 0 turn(s) without a draft, 0 failed turn(s).
- Job quality (`studio-tenant-01a24988fe317514b1f4be3934790b51`): first prompt 2026-12-06T04:07:24.469Z, first draft 2026-12-06T04:07:24.594Z, live 2026-12-06T04:07:31.064Z; 1 conversation(s), 0 turn(s) without a draft, 0 failed turn(s).
- Crew workspace (`studio-tenant-01a249891b1a7e5f99bea82b04789f67`): first prompt 2026-12-06T04:07:31.869Z, first draft 2026-12-06T04:07:31.982Z, live 2026-12-06T04:07:37.534Z; 1 conversation(s), 0 turn(s) without a draft, 0 failed turn(s).
- Installation compliance (`studio-tenant-01a249893829751d87637484c506b91d`): first prompt 2026-12-06T04:07:39.311Z, first draft 2026-12-06T04:07:39.427Z, live 2026-12-06T04:07:46.949Z; 2 conversation(s), 1 turn(s) without a draft, 0 failed turn(s).

Times are row timestamps: `studio_conversations.created_at` (first prompt), `studio_conversation_drafts.created_at` (preview), the first `runtime.acknowledged` audit event (state active) at or above the first snapshot generation that installs the feature (live). Decisions are `publication_decisions`; person actions are `audit_events` by `user`, `user_token` or `operator` actors.

## Notes

The scripted model answers only the rehearsal’s sentences, so this report measures the stack,
the policy and the recorder, not a model. Its plans are what today’s primitives can express;
a real model meets the same limits.

### Expressible per feature

- **Equipment**: expressible. A collection on each job, a list of equipment needing attention,
  an edit form and an action that adds an internal note to the job (`jobs.addInternalNote`,
  switched on in the policy) all went live under Recommended with no provider action. A retitle
  went live in policy and History restored 1.0.0. Making the asset tag required on saved
  records was refused by Studio’s storage rules (ADR-0029), with the reason, before publishing.
- **Issue tracking**: expressible, with one review. Logging an issue from a job, an issue queue
  and resolving with an internal note went live in policy. The board in a second turn adds a
  record transition (dragging), which no Recommended rule covers, so it went to review and was
  approved in the Console. Not expressible: a status history on each issue and “when an issue
  escalates, add a note to the job” (limiting primitives: E5 item 5, transitions with history;
  E5 item 6, record automations).
- **Quality scoring**: partly. A rubric collection, a computed score (workmanship × 2 +
  cleanliness + communication) on the form and summary tiles by outcome are expressible. Not
  expressible: a score that uses the job’s evidence (photos, checklist) or is stored, and an
  average score in the summary (limiting primitive: computed values read only the record’s own
  fields and are not stored; summaries count and sum indexed fields only, E5 items 3–4).
- **Team workspace**: partly. A crew workspace listing jobs, per-crew handoff flag lists and a
  handoff form are expressible, but a crew is a choice on each flag: every crew sees every
  crew’s flags, and technicians, who make up crews, cannot open custom pages at all (asking for
  them sends the feature to review under `audience-outside-surface`). Limiting primitives: the
  host contract has no team or membership resource and only the `job-anchored` access class;
  the `custom.page` surface is supervisor/admin only.
- **Installation compliance**: partly. The inspection request, the outstanding inspections list
  and recording the checklist with `jobs.recordInspection` are expressible; recording an
  inspection is not on the no-review list, so it went to review and was approved in the
  Console. Not expressible from Studio: the completion rule (a commercial job completes only
  with the checklist and three verified photos, over $5,000 only with approval). Limiting
  primitives: Studio builds pages only (`lowerPlan`; guards are now refused instead of being
  dropped silently), and provider guard evidence is keyed by feature id, which a tenant’s new
  feature cannot have (ADR-0026).
- **Job page reshape (E6-x)**: the trusted fixture reshaped Acme’s commercial job page,
  Birch’s page stayed the default, and disabling it brought FieldOps’s page back. Its
  “Equipment on site” panel is the fixture’s own: a reshape cannot place a tenant-made
  feature’s view, and Studio cannot author one (E6 productization).

### Fixed before the freeze (each its own commit, with tests)

- A blank Studio could not build any feature: a new feature takes sample people only from
  provider offers, and nothing was offered. The engine now falls back to the host’s committed
  samples (people, page context, no records).
- The publish dialog spun “Checking your changes…” forever when the check could not start; the
  refusal now shows in the dialog with Check again.
- Studio drafts with a completion rule published a revision without it while saying it was
  added; the engine now refuses guards it cannot build, and the explanation names the error,
  not a warning that came first.
- A predicted policy denial in the publish dialog left no record (no Publish button, so no
  request); the control plane now records it once as the tenant’s attempt.
- New permissions read as identifiers (“jobs.notes.write”); they now say what they let the
  feature do, from the contract.

### Experience polish before the freeze (`wp/m5-polish`, each its own commit, with tests)

- A change Studio refuses reads in the administrator’s words: what happened, that the draft is
  unchanged and one next step in FieldOps’s name, said once; the checker’s own words stay
  under Technical details for provider staff.
- Home no longer reopens a conversation a published version closed: Change opens a new
  conversation from the live version.
- Policy reasons say what the change does and what happens to it, with page titles and what an
  action does; rule ids stay under Technical details, and Studio names FieldOps.
- A page about one job previews a sample job that exists and says which, with a control to
  show another; a missing item resource (`jobs.get`) answers from the list sample
  (`jobs.list`), in Studio and in the Console’s review preview.
- FieldOps’s header keeps many feature pages on one row: a few beside Jobs, the rest under
  More (Features on a phone).

### Rough edges left (not fixed: larger)

- The live preview of a page about one job opened from Customize has no job to show: it says
  so and switches to sample data in one click, but cannot list the admin’s own jobs (that
  needs a relay read the draft does not make).
- The scripted model always reports “Rewrote the whole draft”, so turn-by-turn change lines
  are only meaningful with a real model.
