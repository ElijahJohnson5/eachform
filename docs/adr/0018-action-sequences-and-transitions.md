# ADR-0018: Typed action sequences on page forms, and a narrow transition operation

- **Status:** accepted for the FieldOps reference slice (verified by the M3 slice 2 local and
  managed e2e tests); tentative for sequences of more than one action, for catalog effects other
  than `idempotency: "key"` and for sequences on slot trees (all refused today)
- **Date:** 2026-12-04
- **Spec refs:** spec §5.3 (feature storage), §6 (host actions, idempotency), §7 (UI protocol);
  ADR-0011 (actions and idempotency), ADR-0015 (catalog and plans), ADR-0016 (access classes),
  ADR-0017 (managed declarative bundles); `docs/phase0/m3-slice2-issue-resolution.md`

## Context

M3 slice 2: a supervisor resolves a customer issue after its job is completed and leaves an
internal note on the job. Customer Issue Tracking is a plan-only feature (ADR-0015/0016). Two
things it could not express:

1. **A workflow of two effects.** Page forms write one record (`saveRecord`/`createRecord`) and
   never call host actions (ADR-0016 rule 12). Here a record change and a host action must both
   happen, in order, with inputs taken from the record and the form, and a failure between them
   must never look like success or be repeated by a retry.
2. **A change on a completed job.** FieldOps' access class refuses `update` on a completed job's
   records (and Equipment Management relies on that). Resolving an issue afterwards is legitimate,
   but only that: one field, from known states, by supervisors and admins.

No two-phase commit is available: the record lives in the SDK's feature storage and the note in
the app's tables, and a host action is an opaque function.

## Decision

1. **Action steps on page forms (`ui-tree` `formSubmit.steps`).** A page form may, instead of
   `saveRecord`/`createRecord`/`thenAction`, carry 1–4 steps, each with a unique `id`:
   - `{ id, transition: { record, field, from[], to } }`: moves one string field of one of the
     tree's record sources from one of `from` to `to` (`to` not in `from`); at most one per form.
   - `{ id, action: { name, input } }`: a host action, each input a literal, a `data.*`/`slot.*`
     binding or `form.<field>` of the same form.

   Semantic rules (Rust and TS, conformance fixtures): the record is a declared record source;
   the field is a property of type string, not the anchor, whose enum allows every state
   (`compat`); `form.*` names a field of the form. Slot trees cannot carry steps.

2. **The resolved form names its steps** (`slot-resolution` `resolvedForm.steps`): a
   transition's substituted record locator and an action's name. Every action is in the panel's
   `actions`; the steps are the tree's, in order.
3. **A `transition` record operation.** `recordOperation` gains `transition` (grants list up to
   five operations). It is granted per installation like the others (`collectionOperations`,
   signed in managed snapshots per ADR-0017), and the access class registers it with its own
   rule and roles. A page whose form transitions a collection is withheld without the grant,
   exactly like a page that writes without `update` (ADR-0016 Decision 8). FieldOps' rule:
   `transition` is allowed for supervisors and admins on any job they can access, completed or
   not; `update` keeps refusing completed jobs, and equipment rules are unchanged.
4. **The SDK runs a transition narrowly.** It reads the stored record, checks the version the
   page read (`version_conflict` 409 with the current record), checks the current value is one of
   `from` (`transition_not_allowed` 409), writes the record with only that field changed,
   compare-and-set, with an attempt tag derived from (execution, step) so a retry recognizes its
   own earlier write. The browser sends only the form's own fields (`note`); any other field is
   `invalid_values` 422. The transition is audited like any record write.
5. **Executions and a journal.** One submit is one execution, identified by
   sha256(tenant, feature, page, form, actor, idempotency key). Its journal lives in the SDK's
   storage under a system key scoped by tenant and feature (`_sys/sequences/<feature>/<execution>`),
   written compare-and-set, with a 5 minute lease and a 30 day expiry. It holds the actor, the
   digest of the normalized input (values, expected version, resolved records, route context) and
   each step's state, version and action key. State machine (`packages/server-sdk/src/sequence.ts`):
   1. **Claim.** A new execution journals every step `pending`. A retry must have the same actor
      and normalized input, else `idempotency_conflict` (409); while another attempt holds the
      lease, `sequence_in_progress` (409); a completed execution is replayed (200, nothing runs).
   2. **Authorize** every step not yet done before the first runs, and each again just before it
      runs (the host's rules are evaluated at the moment of each effect).
   3. **Run** in order, skipping steps that already succeeded. An action step's idempotency key
      is sha256(execution, step id, canonical input) and is journaled before the action runs, so
      every attempt uses the same key and the existing action idempotency (ADR-0011) prevents a
      second effect. A step ends `succeeded`, `failed` (definitely not done: refused, invalid,
      `run` threw) or `unknown` (may have taken effect: timeout, outcome unknown, a write that
      failed midway).
   4. **Answer.** All succeeded: 200 with the refreshed panel and `steps`. Nothing done and the
      failure definite: the journal is removed and the answer is the step's own (403, 404, 409,
      422, the action's problem), as if the form were a single write. Otherwise `submit-problem`
      `sequence_incomplete` (500) with `outcome` `partial` (a succeeded and a failed step; a retry
      resumes) or `unresolved` (a step is `unknown`; a retry re-checks it through its attempt tag
      or key and never repeats it), `steps` (each `succeeded`/`failed`/`unknown`/`pending`, a code
      only on failed or unknown ones) and the panel. Success is never reported before every step
      succeeded.

   The browser (`@eachform/react`) keeps the key, values and expected version of an incomplete
   attempt and resends them verbatim on the next submit of that form, so "try again" resumes the
   same execution.

6. **Actions in catalogs and plans.** A catalog action capability may be authorable only with an
   `effect` (`description`, `idempotency: "key"`, `transactional: false`), registered by the host
   with `catalog.effect`; without one it is reported `catalog.effect_unknown` and not authorable.
   A page surface lists the actions its pages may run (`pageSurface({ actions })`, a catalog
   `triggers` relationship). A plan's `action` view names a record (like a detail view), its
   `steps` (`transition` of a field; `action` with input bindings `const`, `context`, `field`,
   `record` or `input`) and `fields` of kind `input` (form inputs typed from the action input they
   feed). `eachform plan check` type-checks every binding against the catalog's action schema
   (`plan.binding.type_mismatch`, `plan.binding.missing_required`, …) and requires the
   `transition` operation on the access class; `plan build` lowers it to a form with `steps` and
   adds the actions to `requires.actions`. Nothing in the SDK, runtime or CLI names a feature or an
   action.

## Alternatives considered

- **Widen FieldOps' `update` rule to completed jobs for supervisors.** One line, but every plan's
  edit view (equipment included) could then rewrite any field of a completed job's records.
  Refused: the narrow operation changes one field between declared states.
- **A host action that resolves the issue and writes the note in one transaction.** Atomic, but it
  is per-feature host code reaching into feature storage, which ADR-0016 rules out.
- **Saga with compensation (re-open the issue when the note fails).** Compensation can fail too,
  and undoing a visible state change is worse than finishing it. Forward recovery through a
  journal and idempotency keys is simpler and never repeats an effect.
- **Client-side orchestration (the browser calls a write, then an action).** The browser would
  hold the sequence and could stop between steps or skip one. Refused: the host-side SDK owns it.
- **Treating every failure as retryable.** A timeout may have committed; retrying could write a
  second note. Unknown outcomes stay unresolved until someone looks (an open question below).

## Consequences

- One-time host changes per app: register the action(s) with `catalog.effect`, list them on the
  page surface, and add a `transition` rule and roles to the access class. Per feature: zero host
  code (FieldOps: `jobs.addInternalNote`, `job_notes`, the job-anchored class's `transition` rule).
- Installations must be granted `transition` explicitly; existing grants are unchanged and pages
  without steps behave as before. Older runtimes and SDKs refuse trees with `steps` (closed
  schemas), so a feature using them needs this protocol version end to end.
- The journal costs one storage key per execution (expiring after 30 days) and two to four
  compare-and-set journal writes per submit. A sequence is at most four steps with one transition.
- `unresolved` needs a human: the SDK never retries an unknown action step. The panel shows the
  record as it is; the host can see the note (or its absence) in its own tables.
- The bundle size of `@eachform/react` grew to about 59 KiB (bound raised to 60 KiB).

## Verification

- Protocol: Rust and TS conformance over the new valid and invalid fixtures (`ui-tree`,
  `slot-resolution`, `submit-response`, `submit-problem`, `capability-catalog`, `feature-plan`,
  `local-installation-config`) and the `ui-tree-storage` compatibility cases; both pass.
- Runtime: `crates/runtime/tests/sequence_pages.rs` (grant, action checks, slot refusal, resolved
  steps). SDK: `packages/server-sdk/src/sequence.test.ts` (success and replay, refusals,
  `transition_not_allowed`, stale version, `idempotency_conflict`, partial then resume, unknown).
  CLI: `packages/cli/src/plan/action-view.test.ts`. React: `sequence-resume.test.ts`.
- FieldOps: `src/server/jobs/notes.db.test.ts`; `mise run e2e` (`issues-resolve.e2e.ts`, in the
  browser); `mise run e2e:managed` (`issues-managed.e2e.ts` with `issues-managed/*.ts`): managed
  publish of the plan, success on a completed job with one note, technician and tenant-b
  refusals, invalid transitions, partial failure injected with a temporary `CHECK (false)`
  constraint then a resuming retry, an unknown outcome injected with a held table lock, and the
  unchanged `update`/equipment refusals on completed jobs. Results:
  `docs/phase0/m3-slice2-issue-resolution.md`.
