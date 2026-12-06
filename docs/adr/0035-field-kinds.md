# ADR-0035: Field kinds, list order and additive choices

- **Status:** proposed; implemented (E5-1). Reference resolution and the money input's locale
  handling are tentative
- **Date:** 2026-12-05
- **Spec refs:** §5 (feature storage), §6.3 (change facts, publish policy), §13 (adding a field
  type); docs/plans/adaptive-experience-plan.md E5

## Context

Feature records could hold short text, numbers, whole numbers, yes/no and choices. "Add a due date
and a priority" therefore produced a free-text box and a list that could not be sorted, and an
amount had to be a float. Adding a value to a published choice field was refused as a storage
change, so a tenant could not add a priority level without a breaking publish.

Feature storage forbids JSON Schema `format` and `pattern` (WP-P2R): regular expressions and
format validators differ between Ajv and the Rust validator, and patterns are a ReDoS surface. Any
new type has to be checkable identically, without regular expressions, in the host SDK, the browser
and the runtime.

## Decision

**A closed `kind` annotation, not `format`.** A record property may carry `kind`:

| Kind        | On        | Extra member          | Value                                                           |
| ----------- | --------- | --------------------- | --------------------------------------------------------------- |
| `date`      | `string`  |                       | A calendar day `YYYY-MM-DD`, years 0001-9999, no time zone      |
| `dateTime`  | `string`  |                       | A UTC instant, exactly `YYYY-MM-DDTHH:MM:SS.sssZ`               |
| `longText`  | `string`  |                       | Text with line breaks (`maxLength` up to 10,000; default 2,000) |
| `reference` | `string`  | `entity`              | The id of a host entity, from a catalog resource                |
| `money`     | `integer` | `currency` (ISO 4217) | Integer minor units of the currency (cents; yen for JPY)        |

Semantic checks keep kinds unambiguous: no `enum`/`const` or length bounds on dates, no
`multipleOf` on money, `entity` and `currency` exactly with their kind. Number, whole number,
yes/no, short text and choice (`enum`) stay plain JSON Schema types. Kinds are checked by code
(`@eachform/protocol/values`, `crates/protocol/src/field_kinds.rs`), never by a pattern.

**Date semantics.** A `date` is the same day for everyone and is shown without a time-zone shift.
A `dateTime` is an instant: people enter and read it in their own time zone and it is stored in
UTC, so text order is time order. **Money is never a float**: it is parsed from and formatted to
text with integer arithmetic only; more decimals than the currency has is an error, never rounded.

**One rule set for client and server.** `@eachform/protocol/values` (pure, dependency-free, safe
under a strict CSP) holds the value checks, money parsing and formatting, date formatting,
reference options and list order. The host SDK's submit checks and record validation and the React
renderer's inputs and client checks call the same functions, so their answers cannot drift.

**Distinct UI nodes so hosts can map them.** `dateInput`, `dateTimeInput`, `moneyInput`,
`textArea` and `referenceSelect` render as the host components `DateInput`, `DateTimeInput`,
`MoneyInput`, `TextArea` and `ReferenceSelect`, with SDK defaults. `keyValue` items take a
`format` (date, dateTime, money, reference, choice) for display. `eachform doctor` warns (EF0155) when an
app styles `Input` but leaves these to the defaults.

**References resolve on the server from the catalog.** A reference to `entity` can be authored
only when the catalog has an authorable resource with no required input whose `names`
relationship maps `/items/id` to that entity and gives a `label` pointer, and the page's surface
may read it. Lowering adds that resource to the page's data (`ref<Entity>`) and the manifest's
`requires.resources`. On submit the host SDK reads the resource itself and accepts only an id it
returned; the browser's options are display only. The reference app exposes `users.list` (members
of the tenant) and labels `jobs.list` by title.

**List order.** A collection list view in a plan may have `sort: {field, direction}`; lowering
writes `orderBy` on the tree query. Values of the field's type come first in their natural order
(dates and instants by time, numbers, `false` before `true`, a choice by its declared position),
missing values last in either direction, ties by creation. The host SDK orders on the server from
its own tree and collection declaration, never from the browser. PlanOps `setViewFilter` takes an
optional `sort` (`null`: creation order).

**Adding a choice is additive.** Widening a string `enum` (and nothing else) keeps every saved
record valid, so compatibility allows it and change facts report it as `schema.additive` with
`choices: [{field, values}]`. The Recommended preset's `own-data` rule permits it, and the reason
says "adds the choice “urgent” to priority on tasks". `addEnumValue` therefore accepts published
fields. Removing or renaming a value stays `property_changed` (breaking): `removeEnumValue` refuses
a published value and still removes one added in the draft.

**Clearing a stored value.** Storage has no `null`: an empty field is left out. In a form
that saves a record, an emptied date, date-time, amount or reference control submits `null`;
the host SDK removes that field from the merged record before the schema check, so an
optional field is cleared and a required one is refused ("This field is required."). Other
controls never take `null`, and creates leave empty fields out as before. Submitted strings
may be as long as a text area allows (10,000 code points).

**Choices read as labels everywhere.** A plan's shown value may carry `options` (value → label)
like a form control; lowering turns it into a `choice` format, so lists and details show
"High" rather than the stored `high`. The checker accepts labels only for values of a record
field's `enum`. Studio's "+ Field" keeps the choices as written; `addField` with `showIn`, and a
hidden choice field shown again, label each value as other entries do or in words (`high` →
"High", `in_progress` → "In progress"; a value that is not all lower case reads as written);
`addEnumValue` labels the new value in every entry that labels the others, as given or in
words. Badges already show enum-like values in words.

**Summaries (ADR-0036).** A summary's sum of a `money` field lowers as money in the field's
currency without the author repeating it (another currency is refused), and a breakdown by a
choice field takes the labels the plan's forms and lists give its values unless the group
labels them itself; unlabelled values read in words as before.

**Determinism.** Lowering adds `format` and the new nodes only for kinded fields and for shown
values with `options`, and action inputs ignore kinds, so plans without either lower to
byte-identical revisions and existing digests are unchanged.

**Plain words.** Studio's "+ Field" offers only what the catalog's `storage.fieldTypes` lists:
Short text, Long text, Number, Whole number, Amount of money (with a currency), Yes or no, Choice
from a list, Date, Date and time, and each referable entity by name ("Person" for users). Lists in
edit mode get an Order control ("Due date, earliest first"). Changelogs and review text say "a
date", "an amount in USD", "a person", "sorts by “Due date”, latest first".

## Alternatives considered

- **JSON Schema `format: date` / `pattern`.** Rejected: formats are validator-specific and patterns
  are the surface WP-P2R removed.
- **Money as `number` with `multipleOf: 0.01`.** Rejected: floats cannot represent cents exactly
  and `multipleOf` on floats differs between validators.
- **Money as a `{amount, currency}` object.** Rejected for now: the currency is a property of the
  field, not of each value, which keeps sorting and summing trivial. A per-record currency would be
  a new kind.
- **One `input` node with a `type`.** Rejected: hosts map components by node type; a date picker
  and an amount field are different components in every design system.
- **References as free ids checked by a guard.** Rejected: guards have no network, and the host
  already owns the list of entities a tenant may see.
- **Treating any enum change as breaking.** Rejected: it made the commonest refinement (one more
  status) need review or a new collection.

## Consequences

- Kinds are an additive schema change: older SDKs refuse a kinded storage document they do not
  know, so a host must upgrade before its catalog advertises kinds (`storage.fieldTypes` gates
  authoring).
- Reference options come from the first page of the resource (at most 100); hosts with more
  entities need a search-capable resource later.
- Sorting orders the records a query scans, not the whole collection, past the store page.
- There are no date range filters yet, and an edit form cannot clear a stored date or amount.
- The money input parses in the viewer's locale; the server's messages use the server's.

## Verification

- `crates/protocol/tests/change_facts.rs` (`a_new_choice_value_is_additive_and_a_dropped_one_breaking`),
  `crates/protocol/tests/publish_policy_choices.rs`, compatibility and invalid fixtures under
  `protocol/fixtures/` (shared by Rust and TS).
- `packages/protocol/src/field-values.test.ts`, `packages/server-sdk/src/submit-values.test.ts`,
  `query-order.test.ts`, `storage/kind-check.test.ts`, `packages/react-sdk/src/kind-fields.test.tsx`.
- `packages/authoring/src/plan/kinds.test.ts` (checks, lowering, unchanged digests),
  `ops/apply-kinds.test.ts`, the authoring evals (25 field kind cases in `evals/cases.json`).
- `packages/studio/src/edit-kinds.test.tsx`; e2e `tests/e2e/src/studio-field-kinds.e2e.ts`.

## Addendum (2026-12-06): host choices

**Status:** implemented. The badge gap below is tentative.

**Context.** Choices read as labels only for a feature's own fields. A host resource's choice
field, such as the job status in FieldOps' `jobs.list`, was shown as its stored value. A list of
jobs on a feature page read "in_progress" next to a job page whose own badge says "In progress".

**Labels come from the provider, in standard JSON Schema.** A contract declares a labelled choice
as `oneOf` branches of `const` with a `title`:
`{ "type": "string", "oneOf": [{ "const": "in_progress", "title": "In progress" }, …] }`. We chose
this over a custom `x-` keyword because every 2020-12 validator, the SDK's `FromJsonSchema` type
inference, and the checker's union reading (`schema-types.ts`) already understand it. FieldOps
builds its status, kind and role choices from the same words its own pages show
(`src/server/eachform-choices.ts`, `src/ui/format.ts`), so the two cannot drift. A plain `enum`
is still a choice, with no labels.

**Lowering applies the `choice` format.** For a resource `list` or `detail` view, wherever it is
placed (a page, a panel, a region), a shown output field whose schema is a string choice gets
`format: { kind: "choice", labels }` (`plan/host-choices.ts`). A value is labelled by its
`title`, or in words when it has none (`in_progress` → "In progress", the same rule Studio uses
for a feature's unlabelled choices). Labels go into the tree, so every renderer, including host
components and the Studio preview, shows the same words, and lowering stays deterministic. There
is no format when the choice has more than 64 values, when a value is longer than 500 characters,
or when a label is not a plain one-line message. A host action input declared the same way is a
select whose options read by the plan's labels, else the titles, else in words.

**Fallback in two places, for two reasons.** Lowering words every declared value, because the
ui-tree's `choice` format needs labels and because the renderer cannot tell a choice from free
text. The renderer also words a value the labels do not name (`humanizeEnum`), because the host
owns its values: a status it adds after a plan was lowered reads "On hold", not `on_hold`.
Before this, such a value showed as stored. The renderer never words text without a `choice`
format, since a name or a code in free text must stay as written.

**Badges.** A `badge` node has no `format`, and an older renderer would refuse a badge with a new
member. So a host choice shown as a badge still reads in words, not by its provider's title. The
renderer now passes the words to the host's `Badge` component, not only to the SDK default.
Before this, FieldOps' own badge printed `in_progress`. The renderer also passes the stored value
as `value`, and a `choice` key-value row passes its stored value as `choice`, so a host can style
a status by its value. FieldOps shows its job statuses as the job page's status pill. Labelled
badges need a renderer capability flag first. That is a known gap, and it is tentative.

**Where host choices cannot appear.** Boards and summaries group only a plan's own collections
(ADR-0036, ADR-0038), so no lane or breakdown is keyed by a host choice. A resource input bound to
a literal, such as Scheduled jobs' `status: "scheduled"`, is a fixed filter that viewers do not
see.

**Digests.** The contract and catalog were re-exported and every reference plan was re-pinned.
The reference plans show the job status only as a badge, so their lowered manifests are
byte-identical (`reference-plans.test.ts`). The guard sources of the two compliance plans changed
only in the plan digest of their provenance. The M5 rehearsal plan shows the status as text, so
its lowering changed: the jobs list's status row has the `choice` format.

**Verification.** `packages/authoring/src/plan/host-choices.test.ts`, `action-view.test.ts`,
`packages/react-sdk/src/kind-fields.test.tsx`, `render.test.tsx`; e2e
`tests/e2e/src/studio-nested-pages.e2e.ts` ("In progress", not "in_progress", on Equipment).
