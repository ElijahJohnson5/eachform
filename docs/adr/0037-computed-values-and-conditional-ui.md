# ADR-0037: Computed values and conditional UI from one pure evaluator

- **Status:** proposed; implemented (E5-4). The `now.timeZone` source (the host's trusted
  context) and the half-away-from-zero rounding rule are `tentative`
- **Date:** 2026-12-05
- **Spec refs:** adaptive experience plan E5-4 and §13; ADR-0015 (plans), ADR-0016 (feature-owned
  records), ADR-0027 (change facts, publish policy), ADR-0029 (plan operations), ADR-0030 (live
  preview), ADR-0035 (field kinds), ADR-0036 (summaries)

## Context

Tenants ask Studio for values derived from a record ("Days open", "Total = quantity × unit
price", "Overdue when the due date is before today") and for forms that adapt ("Show _Reason_
when Status is Rejected", "Required when Kind is Commercial"). A UI tree could already branch on
`data.*`/`slot.*` with a `when` node, but nothing could read what someone is typing, compute a
number, or know what day it is, and the host SDK accepted every field of a form whether or not it
was shown.

Two things must hold. The browser is not trusted: whatever decides a submit (which fields count,
which are required) must be evaluated by the host SDK on the server, and give the same answer the
renderer gave the person filling in the form, or the form lies to them. And nothing here may become
a new runtime: no code, no clock or randomness in guards, no floats in stored money.

## Decision

**One pure evaluator.** Bindings, conditions and computations are evaluated by
`@eachform/protocol/values` (`expression-eval.ts`, `form-rules.ts`): dependency-free, no `eval`,
safe under a strict CSP. The React renderer, the live preview overlay and the host SDK's submit
checks all call it, so they cannot drift. Shared fixtures (`protocol/fixtures/expressions/`)
pin its answers; the renderer, the preview and the server each run them.

**UI tree additions** (all additive; a tree without them is unchanged):

- `form.<field>` binds inside a form read the field's current value: in a `when` test (only fields
  _before_ the `when`, in document order), in a field's `requiredWhen`, and in displayed values
  (text, badge, key-value rows and their `when`) inside the form. Outside a form, never.
- `now.today` reads the request's day (below).
- Computations: `add` (2-8), `sub`, `mul`, `round`, `days`, nested at most 6 deep.
- `requiredWhen` on every field node; `when` on a key-value row.

**Exact arithmetic, deterministic money.** Each number is taken in its shortest round-trip
decimal form (its RFC 8785 text) and computed exactly (big-integer mantissa and scale); only the
result becomes a double. `round` rounds to the nearest integer, **halves away from zero**
(2.5 → 3, −2.5 → −3). Money stays integer minor units: a plan's money × number lowers to
`round(mul(…))`, so 3 × $19.99 is exactly $59.97 and 1.5 h × $33.33 is $50.00 (4999.5 cents rounds
to 5000). There is no division. Any non-number operand, or a result beyond ±(2^53 − 1), gives
`null`, which displays as nothing and satisfies no comparison. `days` is whole calendar days from
the first operand to the second; a `date` is its day, a `dateTime` instant is its day in
`now.timeZone`.

**Where "today" comes from.** The host SDK computes `today` (`YYYY-MM-DD`) from its own clock at
request time, in the IANA time zone the host's trusted context returns from `resolveContext`
(`timeZone`, default `UTC`), and sends it with each panel whose tree binds `now.today`
(`panel.now = {today, timeZone}`). The renderer uses that value, never the browser's clock, so the
form shows what the server will decide. When it checks a submit, the SDK computes today again the
same way: the server's day decides (a form submitted just after midnight is judged on the new day).
Guards never see any of this: they are deny-only rules over hook input with no clock (ADR-0022),
and these expressions run only in the renderer and the host SDK.

**Hidden fields.** A form is walked in document order. A `when` evaluates with the `form.*`
values of the fields before it; a field in a branch that is not shown is _hidden_, and counts as
empty (`null`) for anything after it. The renderer does not render or send a hidden field. The
host SDK **ignores** a value submitted for a hidden field: it is neither checked nor written, so a
stored value stays as it was (no silent data loss when Status goes from Rejected to Approved; the
old reason comes back if it goes back). An unknown field name is still refused.

**Conditional requirement.** A shown field whose `requiredWhen` holds must have a value: not
missing, `null`, empty text or an unchecked checkbox. `form.*` there is each shown field's
submitted value (`null` when not sent or hidden). The renderer marks it required
(`aria-required`, a visible marker) and checks it before sending; the host SDK refuses the submit
with `invalid_values` and "This field is required." otherwise. The storage schema does not change:
`requiredWhen` is only for fields the schema leaves optional.

**Plans.** A display field's `value` may be `{compute}` (`add`, `subtract`, `multiply`,
`daysBetween` over `field`, `record` system fields, `const` numbers, `today`, nested 3 deep); the
checker infers number, money (one currency) or days and lowers money with its `format`. Display
and edit fields take `visibleWhen`, edit fields `requiredWhen`: a `recordCondition` (`equals`,
`notEquals`, `oneOf`, `isSet`, `greaterThan`, `lessThan`, `before`/`after` `today` or a date;
`all`/`any` 2 deep). In a form, conditions and computed operands name the form's controls (a
visibility condition only controls above it, so there are no cycles); in lists and details, the
record's fields. Computed values never reference other computed values, so they cannot cycle.
Lowering wraps a conditional control in a `when`, writes `requiredWhen` and a key-value row's
`when`, and turns computed values into computations; plans without these lower byte-identically.

**Catalog gate.** The catalog's `storage.expressions` (`conditions`, `computed`) says the host SDK
evaluates them; the checker refuses plans using them otherwise, so an older SDK never receives a
tree it would evaluate wrongly.

**Policy.** Conditions and computed values over the feature's own fields change a page's content,
not what it reads, writes or triggers: the change-facts signature is unchanged, so they are
`presentation` (`page.content`), permitted by the Recommended preset. Removing a `requiredWhen` (a
field becomes _less_ required) is also `presentation`, deliberately: storage never enforced it,
every stored record stays valid, and the requirement only ever existed in this tenant's own form
for this tenant's own data. Making a field required in the schema stays `schema.breaking`, and a
condition that newly shows a field the page never showed is attributed like any new shown field.

## Alternatives considered

- **A `visibleWhen` member on field nodes.** Rejected: the tree already had `when`, and its
  semantics ("fields in a branch not shown are not sent") are exactly what we want; the host SDK
  now enforces them too.
- **"Today" from the browser.** Rejected: a decision input from the browser. Display-only use
  would still make the form disagree with the server.
- **Floating-point arithmetic.** Rejected: 0.1 × 3 and 4999.5 cents round differently across
  engines' formatting paths; exact decimals cost a few big-integer operations.
- **Banker's rounding.** Considered; half away from zero is what people expect on an invoice and
  what spreadsheets do. Tentative.
- **Clearing a hidden field's stored value.** Rejected: silent data loss when a condition flips.
- **Storing computed values.** Rejected for now: no reason found that display-only values do not
  serve, and storing would need server-side recomputation on every write and schema evolution.

## Consequences

- An older host SDK cannot evaluate these trees; the catalog gate keeps Studio from authoring them
  until the host upgrades.
- The renderer and the server can disagree only if their ICU time-zone data differ (an instant
  near midnight in `days`); the server decides.
- No date arithmetic beyond whole days yet ("due date + 7 days"), no division, no string functions.

## Verification

- Fixtures: `protocol/fixtures/expressions/*.json` (evaluator and form rules), valid and invalid
  `ui-tree`, `slot-response` and `feature-plan` fixtures; Rust and TS validate the same trees.
- `packages/protocol/src/expression-eval.test.ts`, `form-rules.test.ts`;
  `packages/server-sdk/src/submit-rules.test.ts`; `packages/react-sdk/src/form-rules.test.tsx`;
  `packages/authoring/src/plan/expressions.test.ts`, `ops/apply-expressions.test.ts`, evals;
  `packages/studio/src/edit-expressions.test.tsx`; e2e `tests/e2e/src/studio-conditions.e2e.ts`.
