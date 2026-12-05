# ADR-0029: Plan operations and tool-based authoring

- **Status:** proposed
- **Date:** 2026-12-05
- **Spec refs:** experience plan §8.2–§8.7 (`docs/plans/adaptive-experience-plan.md`); ADR-0015, ADR-0022, ADR-0023, ADR-0024, ADR-0025

## Context

Studio's model answers each turn with a whole `FeaturePlanV1` (ADR-0023). That is slow (the model
rewrites kilobytes to rename one label), fragile (a repair resubmits the whole plan), and it leaves
no meaningful history: the only record of a turn is two plans to diff. The experience plan (§8)
asks for authoring that feels like editing. That needs a typed set of small edits that a model tool
loop (§8.3), direct edits in the preview (§8.5), undo, and recovery from a moved base (§8.4) all
share.

FeaturePlanV1 already names most elements with stable keys: pages by page id, collections by name,
record fields by property name, choices by enum value, action steps by step id, and views by `id`
when a page has `views`. A page with a single `view` has no view id. Labels are not stable: a
rename changes them, and two views may share one.

Storage compatibility (`packages/protocol/src/compat.ts`) decides which collection changes a
published installation can take. A new optional property is compatible. Adding or removing
`required`, changing a property schema (including adding an enum value), removing a property,
indexing an existing field, removing an index and removing a collection are not. The runtime
refuses a revision with any of these.

## Decision

**PlanOp v1.** A batch is `{ opsVersion: 1, ops: [...] }` with 1 to 40 operations. The operations
(`packages/authoring/src/ops/types.ts`):

| Group       | Operations                                                                                                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Feature     | `setFeatureInfo` (description, version), `setPermissions`                                                                                                                           |
| Collections | `addCollection`, `removeCollection`, `addField`, `removeField`, `setFieldLabel`, `setFieldRequired`, `addEnumValue`, `removeEnumValue`, `setIndexes`                                |
| Pages       | `addPage`, `removePage` (and every link to it), `setPageTitle`, `setAudience`, `setNavigation`                                                                                      |
| Views       | `addView`, `removeView`, `setViewFields` (the complete ordered list: visibility, order, labels, badges, choice labels), `setViewFilter` (`where`, `limit`), `addLink`, `removeLink` |
| Actions     | `addActionStep`, `bindStepInput`, `removeActionStep`                                                                                                                                |
| Escape      | `replacePlan`                                                                                                                                                                       |

The §8.2 table has four additions. `setPermissions` exists because nothing else can fix
`plan.permission.missing`. `removeCollection`, `removeField` and `removeEnumValue` exist so every
operation has an exact inverse and a draft can drop what it added. They apply only to elements the
published revision does not have. `addField` takes a position (`before`) and the views to show the
field in (`showIn`). `setFieldLabel` renames a field everywhere it is shown, or in one view (`in`).

**Stable IDs.** Operations address elements by the keys above, never by labels or positions. Links
are addressed by their target page: a view has at most one link per target page. The one missing
ID is resolved without a schema change. `normalizePlan` rewrites a single `view` as
`views: [{ id: "view", … }]`. Lowering already used `view` as that view's data key and form id, so
the lowered bundle is byte-identical. A test lowers every reference and regression plan both ways
and compares the files and the checker's verdict. `applyOps` returns normalized plans. Installed
manifests and the wire format do not change.

**Atomic batches.** `applyOps(plan, ops, { catalog, contract, published })` is pure. It applies
the batch in order to a copy. The first operation whose target is missing, or whose new element
already exists, rejects the whole batch. Next, the storage rules run against the published
revision, then `checkPlan` runs on the result. Any error rejects the whole batch. Each problem
names the operation that caused it (`op`), with a code, a message and an alternative, so a model
can repair one operation. Checker diagnostics are attributed to the last operation that touched
the element the diagnostic points at. `parsePlanOps` validates untrusted input before it is
applied. It checks the envelope, each operation's members, and each plan part (a view, a field
schema, a page) against the protocol's own feature-plan schema. `planOpsSchema()` generates the
batch JSON Schema for a tool definition from the same member table, and a test keeps the two in
agreement.

**Storage rules.** On a collection the published revision has, operations follow the protocol
check:

- A new field must be optional.
- A published field's required-ness never changes, in either direction.
- A published field's schema never changes, so `addEnumValue` on it is refused until E5 extends
  compatibility.
- Indexes are added only on new fields.

The §8.2 wording "only additive-safe directions" would allow making a field optional. The protocol
check counts `required_removed` as incompatible, so this ADR follows the protocol. A backstop runs
the protocol check itself on the result, simulating a version bump, so `replacePlan` cannot bypass
the rules. Issues the draft already had do not block later batches. Operations do not raise a
collection's `version` or the feature version. The build or candidate step does that against the
installation history.

**Changelog.** `changeLines(op, before, after, contract)` generates each line from the operation
and the plans before and after it, never from model text. Lines are written for a tenant admin.
They use field labels, choice labels, page and view titles, roles in words and the contract's
permission descriptions. They never show IDs or enum codes, and a property test checks this over
random batches. Examples:

- "Added field “Asset tag” (optional text) to Equipment, shown on Equipment on this job and Add
  equipment"
- "Renamed “Serial” to “Serial / asset tag” on Out-of-service equipment"
- "Hid “Notes” on Equipment needing attention"
- "Equipment needing attention now lists only records where Status is “Out of service”, at most 20"
- "Removed the page “Edit equipment” and the links to it"

**Inversion.** `invertOps(planBefore, ops)` returns the batch that undoes `ops`. Each operation's
inverse is built from the state before it and verified by replaying it. If an inverse would not
restore that state exactly (canonical JSON), it falls back to `replacePlan` of the state before
the operation. `replacePlan` inverts to `replacePlan(before)`. Seeded random batches of every kind
round-trip exactly, and single-operation inverses never need the fallback. Undo is a new batch
(§8.5), so it goes through the same storage rules: undoing an addition after publication is
refused like any other removal of published storage.

**Rebase.** `rebaseOps(newBase, ops, { …, authoredOn })` re-applies a batch to a newer saved draft
(§8.4). Because operations address stable IDs, this is `applyOps` on the new base. An operation
whose element no longer exists, or whose new element now exists, is a conflict in product language,
named from the draft the batch was written against: "Your rename of “Serial” no longer applies:
the field was removed". A successful rebase adds the note "Applied on top of changes made in
another window" (`REBASED_NOTE`).

**Evals.** `packages/authoring/evals/` holds 62 synthetic requests over the reference catalog: 13
create, 24 refine, 8 clarify, 8 unsupported and 9 adversarial or injected. Each case has held-out
structural assertions. CI runs them with scripted operation batches. A CLI runs a real adapter
manually or nightly, outside the gate, and records success rate, tool calls, whole-plan
replacements, latency, tokens and cost.

### E3-b: the tool loop, turns and direct edits

E3-b builds Studio's turns on these functions (experience plan §8.3–§8.5).

- **Tool loop** (`packages/authoring/src/tool-loop.ts`, `tools.ts`). A model turn is a bounded
  loop with seven tools:
  - `catalog_search` and `catalog_describe`: what the host offers.
  - `plan_read`: the draft as it stands, normalized.
  - `plan_apply(ops, reason)`: validates with `parsePlanOps` and applies with `applyOps`. It
    returns the changelog lines, or `opProblemLine` for each problem, and the model repairs
    inside the loop.
  - `ask`: a question with options to choose from.
  - `finish`.
  - `unsupported`.

  Every tool input is untrusted and checked before it runs. An unknown tool or a malformed input
  is an error result that the model sees, never an exception. `finish` with no applied batch is
  refused the same way.

  A turn makes at most 12 tool calls. It ends at `finish`, `ask` or `unsupported`, or at the
  limit, which ends it `invalid` and saves no draft. Each batch is checked as a unit when it is
  applied. `finish` then pins, lowers and checks the result again. A draft that fails that check
  ends the turn `invalid`, and the last saved draft stays. The batches of a turn that ends with
  a question or as unsupported are discarded. The system prompt stays generic (ADR-0023): it
  names the tools, never the host's features.

  `mode: 'single-shot'` keeps the previous turn as a fallback; its draft is one `replacePlan`
  batch. Tool mode is the default when the adapter has `step`.

- **Adapters.**
  - **Claude:** tool use on the Messages API. It runs adaptive thinking, sends tools with
    `eager_input_streaming`, replays the assistant blocks unchanged, and sends the tool results
    in one user message, with `is_error` set where a call failed. A step that stops at
    `max_tokens` or `refusal` throws.
  - **OpenAI:** Responses API function calls (`store: false`, with encrypted reasoning
    replayed).
  - **Scripted:** scripts tool calls, so CI and e2e run the loop without a model.
- **New features.** The engine takes `start: 'blank'` itself. It drafts from an empty plan with
  the control plane's fixtures. Plans and fixtures are optional engine options: a provider base
  comes with its plan from the control plane, and an offered plan is used only when its lowering
  matches the base's manifest digest. The reference app still passes its committed provider plans
  and fixtures, for offers made without a plan. The reference app's E3-c shim
  (`studio-new-features.ts`, `studio-turn-records.ts`) is gone.
- **Turns.**
  - **Ids:** the browser makes a 128-bit `turnId` (a random UUID) for each request, edit and undo.
  - **Lease:** the relay registers a model turn on the control plane as `running`, with a
    2-minute lease that it renews every 30 s while the turn runs. One model turn runs per
    conversation at a time.
  - **Save:** compare-and-set on `expectedVersion`, with `turnId` as the idempotency key. Saving
    a turn that is already saved stores nothing and answers with the conversation. A turn that
    was stopped, or whose lease ran out (a host that died), is never saved.
  - **Status:** `GET …/turns/{turnId}` answers `saved`, `running` or `failed` (`expired` or
    `stopped`). An unknown turn, or another tenant's, is a uniform 404, which the relay reports
    as `missing`.
  - **Facts:** a save records the turn's batches, its inverse and its changelog lines
    (`studio_authoring_turns`).
  - **Edits:** a direct edit or undo is a turn of kind `edit`. It has no message. It is stored as
    the admin's own `edit` turn and does not count against the conversation's request limit.
  - **Builds:** no draft is built or published while a model turn runs (`turn_running`). Only
    saved drafts are ever built.
- **Rebase.** When a save loses compare-and-set (`stale_draft`), the relay reloads and calls
  `rebaseOps` once through the engine, and the changes then carry `REBASED_NOTE`. If that fails,
  the model turn ends with "Your draft changed while Studio was working…" and the request goes
  back in the box. A batch containing `replacePlan` is never rebased: merging a whole-plan rewrite
  would silently undo the other window's change.
- **Streaming** (`packages/server-sdk/src/studio-turn*.ts`). With `Accept: text/event-stream`,
  `POST …/turns` streams Server-Sent Events through the host's one Eachform route:
  - progress: `status {turnId, text}`, and `ops {turnId, lines, planDigest, preview}`, which is
    provisional and unsaved;
  - then exactly one outcome: `saved`, `question` or `unsupported`, each `{turnId, view}`, or
    `error {turnId, code, message}`.

  The turn runs detached from the browser request, so a dropped connection does not lose it.
  `GET …/turns/{turnId}/events` replays the events after `Last-Event-ID` on the host that runs
  the turn; any other host answers 404, and the browser polls the turn's status instead. `POST
  …/turns/{turnId}/stop` cancels on the control plane first, then aborts locally, so a save
  already in flight is refused. Turns without an id keep the one-shot JSON answer.

- **Direct edits.** `POST …/ops` takes `{turnId, expectedVersion, ops}` or
  `{turnId, expectedVersion, undo: {turnId}}`; for an undo, the relay reads the stored inverse
  from the control plane. The engine applies the edit to the latest saved draft with no model
  call. Undo takes back the newest change that has not been undone, so repeated Undo walks back
  through the turns.
- **Studio.**
  - **While Studio works:** provisional lines (hollow marks) and a provisional preview (a moving
    progress-blue frame captioned "Not saved yet") appear until the turn saves. Publish, Undo
    and edits wait, and Stop is offered.
  - **Dropped connection:** "The connection dropped. Checking whether Studio saved this…". The
    browser reattaches, waits, or shows "Studio's last change wasn't saved. Nothing in your
    draft changed." with Retry, which sends the same text under a new `turnId`.
  - **Reload:** the waited-for turn is kept in `sessionStorage`, so a reload resumes the check.
  - **Edit mode:** rename in place, drag or keyboard reorder (the moves are announced
    politely), hide and show, "+ Field" (name, type, and Required when allowed), and "Who can
    see this?". Each gesture is one batch, saved as its own turn, and shows in the conversation
    as "You …" with Undo.

## Alternatives considered

- **JSON Patch (RFC 6902) over the plan.** It is generic, but it addresses array positions and
  labels, so rebase and changelogs need guesswork. It also can't express the storage rules in the
  model's terms.
- **Add ids to every element in the plan schema.** This would be cleaner long-term, but it changes
  the wire format and every installed plan. Today's keys cover everything except the single view,
  and normalization covers that without a format change.
- **Per-operation checker runs.** Intermediate states are often invalid. For example, a field is
  added before the view that shows it. Checking each batch as a unit is what the experience plan
  asks for and is cheaper.
- **Inverse operations without verification.** Some inverses depend on order: `required` follows
  property order. Replaying each inverse and falling back to `replacePlan` keeps undo exact without
  a special case per operation.
- **WebSockets for the turn's events.** They need an upgrade through the host's route, which not
  every host framework passes through. Server-Sent Events are plain responses through the one
  Eachform route that already exists, and the browser only needs to listen.
- **Running the turn inside the browser's request.** Then a dropped connection aborts the model
  call, and the browser can't tell a saved turn from a lost one. A detached turn with a lease and
  an idempotent save answers that question exactly, after a reload too.
- **Optimistic edits in the browser.** Applying an edit locally first would need the engine's
  operations and checks in the browser. Edits are small, so the round trip is short, and the
  saved view is the only truth shown.
- **Rebasing whole-plan rewrites.** A `replacePlan` batch merged onto a draft that moved would
  silently undo the other change. Such a turn is refused, and the request goes back in the box.

## Consequences

- Studio, the model loop and direct edits share one edit model. History becomes a list of
  meaningful batches, and undo and rebase are deterministic.
- Guard and hook plans have no fine-grained operations, so `replacePlan` is their only edit. E5/E6
  add operations through `opsVersion`.
- Undo after publication is limited by storage compatibility, the same as forward edits.
- `setViewFields` replaces a view's whole field list. A model must send the complete list, which
  keeps it explicit but makes batches larger than a per-field toggle would.
- The changelog's wording is product copy. Changing it changes History for future batches only:
  stored lines are not regenerated.
- A turn's events live only in the host that runs it. A browser that reconnects to another host
  sees no provisional lines, only the turn's status, until the turn saves or its lease runs out
  (at most two minutes after the host died).
- Direct edits are turns, but they are not requests: they don't count against the conversation's
  20 requests. They do raise the conversation's version, so a model turn started before an edit
  is rebased or refused.

## Verification

- `packages/authoring/src/ops/*.test.ts` (E3-a): apply, invert, checker interaction, stable IDs
  under renames, storage rules, rebase conflicts, parser and schema agreement, normalization
  lowering identically, and changelog lines without IDs. All pass.
- `packages/authoring/src/evals/evals.test.ts`: 62 of 62 scripted cases pass. Every applied case's
  assertions fail on the unchanged draft. The harness fails wrong outcomes, refused batches and
  injected audience changes.
- E3-b, `packages/authoring`: the tool loop (`tool-loop.test.ts`: limits, repairs, untrusted
  inputs), both adapters' tool use (`adapter-tools.test.ts`), and the engine's new features,
  edits, undo and rebase (`engine-blank.test.ts`, `engine-edits.test.ts`). All pass.
- E3-b evals: 62 of 62 through the tool loop (80 tool calls, mean 1.29, no whole-plan
  replacement) and 62 of 62 single-shot (`docs/phase4/e3b-evidence.md`).
- E3-b, `packages/server-sdk`: the SSE relay, reattaching, stop, the lease, rebase on a moved
  draft, and edits (`studio-turns.test.ts` and the relay tests). Management: leases, idempotent
  saves, expiry, stop, tenant isolation and builds refused during a turn
  (`tests/studio_turns.rs`). Studio: streaming, recovery, Retry, reload and edit mode
  (`turns.test.tsx`). All pass.
- E3-b end to end: `tests/e2e/src/studio-edit.e2e.ts` (blank, then rename, hide, add a field,
  undo, publish; the team sees exactly the edited feature) and the existing Studio specs pass on
  the managed stack.
- Open: the real-model eval run (latency, tokens and cost). It makes paid model calls, so it runs
  manually or nightly. Until it has run, this ADR stays proposed.
