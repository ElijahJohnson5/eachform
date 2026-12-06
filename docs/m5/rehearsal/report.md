# M5′ rehearsal report (scripted model)

Generated 2026-12-06T02:42:05.966Z from the control plane's records by the M5′ recorder (`tests/e2e/src/m5/recorder.ts`). Freeze: `docs/m5/rehearsal/freeze.md`. Model: scripted.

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
| Equipment               | 0.3 s (pass)     | 6.7 s (pass)  | 3           | 0                            | 0              | 0                          | publish 1.0.0: permit (policy); publish 1.1.0: permit (policy); restore: permit (policy) |
| Customer issues         | 0.1 s (pass)     | 5.3 s (pass)  | 2           | 0                            | 3              | 0                          | publish 1.0.0: permit (policy); publish 1.1.0: review (approved by owner@acme.test)      |
| Job quality             | 0.1 s (pass)     | 5.4 s (pass)  | 1           | 0                            | 0              | 0                          | publish 1.0.0: permit (policy)                                                           |
| Crew workspace          | 0.1 s (pass)     | 4.2 s (pass)  | 1           | 0                            | 0              | 0                          | publish 1.0.0: permit (policy)                                                           |
| Installation compliance | 0.1 s (pass)     | 8.1 s (pass)  | 2           | 0                            | 3              | 0                          | publish 1.0.0: review (approved by owner@acme.test)                                      |

"Prompt → live" for a feature that needed review includes the time it waited for the provider.

## Recorded cases

- **Rollback**: Equipment restore: permit (policy) at 2026-12-06T02:42:00.605Z.
- **Routed to review**: Customer issues publish 1.1.0: review (approved by owner@acme.test) — rules default; request `01a2493a-a353-7db4-8bff-40bca2c6eb65`.
- **Routed to review**: Installation compliance publish 1.0.0: review (approved by owner@acme.test) — rules new-features-and-pages, audience-within-surface, presentation, own-data, authorable-reads; request `01a2493a-79d8-7788-b9e0-9e95562e8965`.
- **Refused by Studio**: Equipment at 2026-12-06T02:42:01.094Z: asked “Every piece of equipment must have an asset tag from now on.”; Studio: “Equipment you already recorded has no asset tag, so the tag can’t become required on saved records. I can add an optional asset tag to the form instead.”
- **Refused by Studio**: Installation compliance at 2026-12-06T02:41:54.089Z: asked “Block completing commercial jobs without the checklist and three verified photos.”; Studio: “Studio's draft did not pass the final checks (Studio cannot build completion rules (guards) yet). Nothing was changed: your last valid preview is kept.”

## Provider actions

Provider person actions not tied to a tenant feature (expected: the reshape fixture install and disable):

- 2026-12-06T02:42:01.477Z installation.created on installation `01a2493a-d281-7a78-b064-dfed743db2e3` by user_token 3:01a24939-cde4-7397-b3c2-4d53de89e692
- 2026-12-06T02:42:03.502Z installation.disabled on installation `01a2493a-d281-7a78-b064-dfed743db2e3` by user_token 3:01a24939-cde4-7397-b3c2-4d53de89e692

## Frozen host, policy and engine

- Every frozen part matches the freeze manifest at report time.
- No publish policy revision after the freeze.
- No contract activation or catalog registration after the freeze.

## Held-out request

No request was sealed (`docs/m5/sealed/held-out.seal.json` is missing).

## Evidence

- Equipment (`studio-tenant-01a2493a02957f3e9a051e70698737e4`): first prompt 2026-12-06T02:41:08.252Z, first draft 2026-12-06T02:41:08.512Z, live 2026-12-06T02:41:14.957Z; 2 conversation(s), 1 turn(s) without a draft, 0 failed turn(s).
- Customer issues (`studio-tenant-01a2493a225970858c2c5dd3802be654`): first prompt 2026-12-06T02:41:16.381Z, first draft 2026-12-06T02:41:16.502Z, live 2026-12-06T02:41:21.643Z; 2 conversation(s), 0 turn(s) without a draft, 0 failed turn(s).
- Job quality (`studio-tenant-01a2493a395c7c62b912cf3fa300c479`): first prompt 2026-12-06T02:41:22.273Z, first draft 2026-12-06T02:41:22.410Z, live 2026-12-06T02:41:27.694Z; 1 conversation(s), 0 turn(s) without a draft, 0 failed turn(s).
- Crew workspace (`studio-tenant-01a2493a565678ad9f3643b5316df72f`): first prompt 2026-12-06T02:41:29.690Z, first draft 2026-12-06T02:41:29.813Z, live 2026-12-06T02:41:33.901Z; 1 conversation(s), 0 turn(s) without a draft, 0 failed turn(s).
- Installation compliance (`studio-tenant-01a2493a6d6277e2a14c3da653ae1a98`): first prompt 2026-12-06T02:41:35.591Z, first draft 2026-12-06T02:41:35.724Z, live 2026-12-06T02:41:43.721Z; 2 conversation(s), 1 turn(s) without a draft, 0 failed turn(s).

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

### Rough edges left (not fixed: host-owned or larger)

- Home reopens the conversation a version was published from and says “You have a draft in
  progress”; it is closed, so changing a live feature takes “Start a new conversation” first.
- Policy reasons in the publish dialog are raw: rule ids (`audience-outside-surface`), page ids
  and “your provider’s review” instead of FieldOps.
- A page that needs a job (`?jobId=`) previews as an empty card in Studio, and the Console’s
  preview of a tenant page reading `jobs.get` fails (“This section could not be displayed”):
  FieldOps’s committed sample data has `jobs.list` output only.
- With five features the host’s header navigation wraps the signed-in user onto a second line
  (host layout).
- The scripted model always reports “Rewrote the whole draft”, so turn-by-turn change lines
  are only meaningful with a real model.
