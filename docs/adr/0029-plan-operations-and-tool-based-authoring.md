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

### For E3-b (not decided here)

E3-b builds on these functions and decides the following. The plan is §8.3–§8.4.

- **Tool loop.** `plan_apply(ops, reason)` validates with `parsePlanOps` and applies with
  `applyOps`. On success it returns the changelog lines. On failure it returns
  `opProblemLine(problem, ops)` for each problem, and the model repairs inside the loop. The loop
  also has `catalog_search`, `catalog_describe`, `plan_read`, `ask`, `finish` and `unsupported`,
  12 tool calls per turn and the existing spend caps. The system prompt stays generic (ADR-0023).
  The single-shot path remains as a fallback whose draft is one `replacePlan` batch.
- **Streaming.** Provisional operations stream as `ops` events with their changelog lines. The
  turn commits once, with its batches.
- **`turnId` recovery.** `turnId` is the idempotency key of the commit. When compare-and-set fails,
  the engine calls `rebaseOps` once and commits with `REBASED_NOTE`. If the rebase has conflicts,
  it ends with "Your draft changed while Studio was working". The lease, the turn lookup and the
  browser's `sessionStorage` handling follow §8.4.
- **History.** History stores the applied batches per turn. Undo posts `invertOps` of a turn's
  batches as a new turn.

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

## Verification

- `packages/authoring/src/ops/*.test.ts` (E3-a): apply, invert, checker interaction, stable IDs
  under renames, storage rules, rebase conflicts, parser and schema agreement, normalization
  lowering identically, and changelog lines without IDs. All pass.
- `packages/authoring/src/evals/evals.test.ts`: 62 of 62 scripted cases pass. Every applied case's
  assertions fail on the unchanged draft. The harness fails wrong outcomes, refused batches and
  injected audience changes.
- Open: the real-model eval run and the tool-loop engine tests (E3-b).
