# M3 slice 2: resolve a customer issue after its job is completed, with an internal note

Branch `wp/m3-managed-actions`, on `1caba84`. Not committed by the implementing agent (the lead
commits). Decision record: [ADR-0018](../adr/0018-action-sequences-and-transitions.md).
Date: 2026-12-04. Toolchain: Node v26.14.0, rustc and laravel-rust as pinned in `mise.toml`,
`rust-toolchain.toml` and `Cargo.toml`.

## The design as built

A supervisor opens an issue (`/custom/issue-status?recordId=…`), types an internal note and
presses **Resolve issue**. One submit runs a reusable, typed **action sequence**:

1. `resolve`: a **transition** of the issue's `status` from `open` or `in_progress` to
   `resolved`. Only that field changes, compare-and-set on the version the page read.
2. `note`: the host action **`jobs.addInternalNote`** `{ jobId, text }`, with `jobId` bound from
   the issue record and `text` from the form's `note` input.

Layer by layer (nothing below names a feature or an action):

| Layer                     | What                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protocol                  | `ui-tree` `formSubmit.steps` (transition / action, 1–4, one transition); `slot-resolution` `resolvedForm.steps`; `submit-response.steps`; `submit-problem` `sequence_incomplete` with `outcome` (`partial`/`unresolved`) and `steps`; `recordOperation` `transition`; catalog action `effect`; plan `action` view. Semantic and compatibility rules in Rust and TS with shared fixtures. |
| Runtime                   | Page forms may carry steps (slot trees may not, rule 14); a transition needs the installation's `transition` grant (else the page is withheld like an unknown page); each action step is checked like a `thenAction` (requested, declared, granted). The resolved page names each step's record or action.                                                                               |
| Server SDK                | `runSequence` (`sequence.ts`), steps (`sequence-steps.ts`) and journal (`sequence-journal.ts`); the access class's `transition` rule and roles; `pageSurface({ actions })`; `catalog.effect`.                                                                                                                                                                                            |
| React SDK                 | Validates and renders step forms; on `sequence_incomplete` keeps the attempt (key, values, version) and resends it on the next submit (`sequence-resume.ts`).                                                                                                                                                                                                                            |
| CLI                       | `plan check` type-checks an `action` view's bindings against the catalog and requires `transition` on the access class; `plan build` lowers it (`action-lower.ts`); `install --operations` accepts `transition`.                                                                                                                                                                         |
| Management                | Stores and signs `transition` like the other operations (5 values).                                                                                                                                                                                                                                                                                                                      |
| FieldOps (one-time, host) | `jobs.addInternalNote` with `job_notes` (migration 0007), permission `jobs.notes.write`, catalog effect; the `custom.page` surface lists the action; the `job-anchored` access class gains `transition` (roles supervisor and admin; rule: the job is accessible to them, completed or not).                                                                                             |

The SDK's state machine (claim → authorize all → run in order → answer) is in ADR-0018,
Decision 5, and in the doc comment of `packages/server-sdk/src/sequence.ts`.

## Plan change (Customer Issue Tracking 1.0.0 → 1.1.0)

Only the plan: `version` 1.1.0, `permissions` gains `jobs.notes.write`, and the `issue-status`
page gains one view (pins re-pinned to the new catalog and contract):

```json
{
  "id": "resolve",
  "kind": "action",
  "title": "Resolve with an internal note",
  "collection": "issues",
  "record": { "context": "recordId" },
  "steps": [
    {
      "id": "resolve",
      "transition": { "field": "status", "from": ["open", "in_progress"], "to": "resolved" }
    },
    {
      "id": "note",
      "action": "jobs.addInternalNote",
      "input": { "jobId": { "field": "jobId" }, "text": { "input": "note" } }
    }
  ],
  "fields": [{ "input": "note", "label": "Internal note" }],
  "submitLabel": "Resolve issue"
}
```

`eachform plan check` type-checks `jobId` (record field, string) and `text` (form input, a
string of at most 500 characters, from the action's input schema) against
`action:jobs.addInternalNote` in the catalog, and requires the catalog's `job-anchored` class to
offer `transition`. The lowered form:

```json
{
  "type": "form",
  "id": "resolve",
  "submit": {
    "steps": [
      {
        "id": "resolve",
        "transition": {
          "record": "resolve",
          "field": "status",
          "from": ["open", "in_progress"],
          "to": "resolved"
        }
      },
      {
        "id": "note",
        "action": {
          "name": "jobs.addInternalNote",
          "input": {
            "jobId": { "bind": "data.resolve.body.jobId" },
            "text": { "bind": "form.note" }
          }
        }
      }
    ]
  },
  "children": [
    {
      "type": "input",
      "inputType": "text",
      "name": "note",
      "label": "Internal note",
      "maxLength": 500
    }
  ],
  "submitLabel": "Resolve issue"
}
```

## Transition policy

- The installation must be granted `transition` on `issues` (local config and managed snapshot).
- The access class decides per record: FieldOps allows `transition` for supervisors and admins
  on any job they can access, including completed jobs; `update` still refuses completed jobs,
  and Equipment Management is unchanged (both re-verified by the managed e2e).
- The SDK writes only the declared field, from a declared state, at the version the page read.
  A submit that sends any field other than the form's inputs is refused whole (422).

## Failure and retry semantics (verbatim, managed run)

Failure injected in the app's database, not through a host hook: `ALTER TABLE job_notes ADD
CONSTRAINT e2e_job_notes_blocked CHECK (false) NOT VALID` for the first attempt, dropped before
the retry. The retry resends the same idempotency key, values and expected version (what the
React form does). `panel` (the refreshed page, several KiB) is elided as `"…"`; everything else is verbatim from
the full `mise run e2e:managed` run. (In an earlier single-file run the retry's succeeded step
still carried `"code":"action_failed"` from the first attempt; fixed in the SDK and now refused
by the protocol: only a failed or unknown step has a code.)

First attempt, `500`:

```json
{
  "type": "about:blank",
  "title": "Partly done",
  "status": 500,
  "detail": "Some steps were done and a later one failed. Submit again to finish; done steps are not repeated.",
  "code": "sequence_incomplete",
  "traceId": "3d3dce05d332ec4fee8c6c8f8d66bc7a",
  "outcome": "partial",
  "steps": [
    {
      "id": "resolve",
      "kind": "transition",
      "state": "succeeded"
    },
    {
      "id": "note",
      "kind": "action",
      "state": "failed",
      "code": "action_failed"
    }
  ],
  "panel": "\u2026"
}
```

Retry of the same attempt, `200`:

```json
{
  "panel": "\u2026",
  "steps": [
    {
      "id": "resolve",
      "kind": "transition",
      "state": "succeeded"
    },
    {
      "id": "note",
      "kind": "action",
      "state": "succeeded"
    }
  ]
}
```

The issue moved once (version 1 → 2), and `job_notes` holds exactly one note. The app's action
audit shows `failed` (`action_failed`) then `succeeded` for the same idempotency key.

Unknown outcome: a held `LOCK TABLE job_notes IN EXCLUSIVE MODE` keeps the insert waiting past the
action's 10 s deadline. First attempt, `500`:

```json
{
  "type": "about:blank",
  "title": "Outcome unknown",
  "status": 500,
  "detail": "A step may have taken effect, but its result is unknown. It is not repeated; check before trying again.",
  "code": "sequence_incomplete",
  "traceId": "b17069d16f10f9a9952a04665c489230",
  "outcome": "unresolved",
  "steps": [
    {
      "id": "resolve",
      "kind": "transition",
      "state": "succeeded"
    },
    {
      "id": "note",
      "kind": "action",
      "state": "unknown",
      "code": "action_timeout"
    }
  ],
  "panel": "\u2026"
}
```

The insert commits once the lock is released (one note). Retry of the same attempt, `500`:

```json
{
  "type": "about:blank",
  "title": "Outcome unknown",
  "status": 500,
  "detail": "A step may have taken effect, but its result is unknown. It is not repeated; check before trying again.",
  "code": "sequence_incomplete",
  "traceId": "576db058245e7360ba8246cb8014de5c",
  "outcome": "unresolved",
  "steps": [
    {
      "id": "resolve",
      "kind": "transition",
      "state": "succeeded"
    },
    {
      "id": "note",
      "kind": "action",
      "state": "unknown",
      "code": "action_in_progress"
    }
  ],
  "panel": "\u2026"
}
```

The SDK never runs an unknown step again; a person checks the job's notes.

## Managed publish steps and digests

Like slice 1 ([m3-slice1-managed-equipment.md](m3-slice1-managed-equipment.md)), with the new
grants:

```sh
eachform plan build apps/reference-field-service/eachform/plans/customer-issue-tracking.plan.json \
  --catalog apps/reference-field-service/eachform/contracts/fieldservice.catalog.json \
  --contract apps/reference-field-service/eachform/contracts/fieldservice.contract.json \
  --out target/issues-bundle
eachform contracts push apps/reference-field-service/eachform/contracts/fieldservice.contract.json --app fieldservice --env development
eachform contracts activate <contract digest> --app fieldservice --env development          # publisher
eachform feature push target/issues-bundle --app fieldservice                                # engineer
eachform build start --app fieldservice --env development --feature customer-issue-tracking --revision <n> --wait
eachform release approve <build id> --digest <artifact digest> --trust-root target/dev-keys/trust-root.json   # publisher
eachform install tenant-a customer-issue-tracking --app fieldservice --env development \
  --artifact <artifact digest> --grant jobs.read --grant jobs.notes.write --collection issues \
  --operations issues=create,list,read,transition,update
```

| What                                          | Digest                                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------------------- |
| FieldOps contract                             | `sha256:f492ce49c01329e0edbab630cb4ac15b494ccb1b6811057891d6035850108869`                |
| FieldOps catalog                              | `sha256:bb2f74f65d787e3fe666fc1b72d4e4cd43d63b2b9c335abd3d34aecac4359ac2`                |
| Issue plan manifest (`plan build`, approved)  | `sha256:2ebe052c9b76ebf17eadb06937e394dd7bf6025d09689a9a652037af29088c96`                |
| Issue artifact (full run, per build)          | `sha256:71af8e2d241516e58f2e2df3f27bc28ed808a0a04cc2f16a15aaf1a261a4be8d` (generation 2) |
| Equipment plan manifest (unchanged plan body) | `sha256:8dd766649bf079cc761960dfad8a7b0789974230b87ea8e5d5e0e5c6eb7bdffe`                |

The e2e test asserts that the approved descriptor's manifest digest is the one `plan build`
printed and that the signed snapshot carries the issue installation with grants
`["jobs.notes.write","jobs.read"]` and `collectionOperations`
`{"issues":["create","list","read","transition","update"]}`; the signed installation index lists
no tenants (no guard anywhere).

## Tests

| Where                                                           | What                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Protocol fixtures (Rust and TS conformance)                     | 7 valid, 24 invalid fixtures; 6 compatibility cases                                                                                                                                                                                                    |
| `crates/runtime/tests/sequence_pages.rs`                        | grant needed, action steps checked, slot trees refused, resolved steps                                                                                                                                                                                 |
| `packages/server-sdk/src/sequence.test.ts`                      | success and replay, `idempotency_conflict`, role refusal, `transition_not_allowed`, stale version, action refusal before the transition, partial then resume, unknown                                                                                  |
| `packages/cli/src/plan/action-view.test.ts`                     | plan checks and lowering                                                                                                                                                                                                                               |
| `packages/react-sdk/src/sequence-resume.test.ts`                | version source and resume rule                                                                                                                                                                                                                         |
| `apps/reference-field-service/src/server/jobs/notes.db.test.ts` | once per key, other organization, key reused for another job                                                                                                                                                                                           |
| `tests/e2e/src/issues-resolve.e2e.ts` (`mise run e2e`)          | Chromium: resolve on a completed job, one note; `update` refused; second resolve `transition_not_allowed`                                                                                                                                              |
| `tests/e2e/src/issues-managed.e2e.ts` + `issues-managed/`       | managed publish; success in Chromium (one note, audited, only `status` changed); technician and tenant-b supervisor 404 with nothing changed; invalid transitions; partial/retry; unknown; `update` and equipment edits/creates on a completed job 403 |

Refusals recorded verbatim in the managed run (`E2E_VERBOSE=1`, trace ids vary):

```text
technician resolves: 404 {"type":"about:blank","title":"Not found","status":404,"detail":"This form or button does not exist.","code":"not_found",…}
tenant-b supervisor resolves: 404 {"type":"about:blank","title":"Not found","status":404,"detail":"This form or button does not exist.","code":"not_found",…}
update an issue on a completed job: 403 {"type":"about:blank","title":"Forbidden","status":403,"detail":"This request is not allowed.","code":"forbidden",…}
edit equipment on a completed job: 403 {"type":"about:blank","title":"Forbidden","status":403,"detail":"This request is not allowed.","code":"forbidden",…}
resolve from a disallowed state (resolved via the edit form while the job was open): 409 {"title":"Not allowed in this state","status":409,"detail":"This record is no longer in a state that allows this. Reload it.","code":"transition_not_allowed",…}
resolve with another field (severity): 422 {"title":"Invalid values","status":422,"detail":"Some values are not valid.","code":"invalid_values",…}
resolve an already resolved issue: 409 {"code":"transition_not_allowed",…}
resolve with a stale version: 409 {"title":"Changed by someone else","code":"version_conflict","current":{"version":2,…},…}
```

### Gate results

Run one at a time on 2026-12-04, infra up. Exit statuses are the final runs after the last
code change (protocol rule "only a failed or unknown step has a code").

| Command                                                                     | Exit | Result                                                                                                                                                                            |
| --------------------------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise x -- pnpm exec tsc -b`                                                | 0    |                                                                                                                                                                                   |
| `mise run ts:lint`                                                          | 0    | first run had 12 findings in my code (shadowing, type-only import, unsafe/unnecessary assertions, mock type parameters, function scoping, an unused import); fixed                |
| `oxfmt --check` (103 changed or new files, not the two untracked plan docs) | 0    |                                                                                                                                                                                   |
| `mise run repo:lint`                                                        | 0    |                                                                                                                                                                                   |
| `cargo fmt --all --check`                                                   | 0    | after `cargo fmt --all`                                                                                                                                                           |
| `mise run rust:lint`                                                        | 0    |                                                                                                                                                                                   |
| `cargo nextest run -p eachform-protocol -p eachform-runtime`                | 0    | 321 passed, 12 skipped; protocol rerun after the last change: 67 passed                                                                                                           |
| `cargo nextest run -p eachform-build-worker`                                | 0    | 51 passed                                                                                                                                                                         |
| `mise run ts:test`                                                          | 0    | 3234 passed, 109 skipped                                                                                                                                                          |
| `mise run management:test`                                                  | 0    | 148 passed                                                                                                                                                                        |
| `mise run refapp:test`                                                      | 0    | 119 passed (first run failed 1: the catalog test expected no authorable action; updated)                                                                                          |
| `mise run refapp:contract-check`                                            | 0    | contract and catalog up to date                                                                                                                                                   |
| `mise run e2e`                                                              | 0    | 10 files, 77 passed                                                                                                                                                               |
| `mise run e2e:managed`                                                      | 0    | first attempt, no retry: 4 files, 28 passed, 331 s. Before it, the slice 2 file alone: 1st run 7 failed (expected operations unsorted; installs never happened), 2nd run 7 passed |
| `mise run onboarding:smoke`                                                 | 0    | time to first panel 6363 ms                                                                                                                                                       |

## One-time host and policy changes

Per app, once (FieldOps): the `jobs.addInternalNote` action (`src/server/jobs/notes.ts`,
`job_notes` migration 0007, permission `jobs.notes.write`, catalog meaning and effect), the action
listed on the `custom.page` surface, and the `job-anchored` class's `transition` operation, roles
and rule (`src/server/eachform.ts`). Per feature: **zero host code**; the issue feature changed
only its plan. Per installation: grant `jobs.notes.write` and the `transition` operation.

## Demo

```sh
mise run infra:up
mise run refapp:seed           # demo organizations, users and jobs
mise run refapp:runtime:up     # runtime sidecar with the plan bundles (refapp:runtime-config)
mise run refapp:dev            # the app on http://localhost:3000
```

1. Sign in as `supervisor@acme.test` (password `field-service-demo`) at
   http://localhost:3000/login.
2. **Issues by job** → a job → **Log an issue** (status starts `open`).
3. Complete the job (or pick a completed one); **Change status** on the issue now answers
   "Forbidden".
4. On the issue page, type an internal note and press **Resolve issue**: the status shows
   `resolved`; the job's note is in `job_notes`.
5. Press it again: "Not allowed in this state".
6. As `tech1@acme.test` or `supervisor@birch.test`, the issue page is not found.

## Open questions

- **Catalog effective roles.** The catalog says which roles an access class grants
  `transition` to, but not who effectively may run a page (surface permissions, plan audience,
  action permissions, class roles combined). `plan check` cannot warn when an audience can never
  pass a step.
- **Self-contained plan schema.** `feature-plan` still references other schemas (`ui-tree`
  bindings, catalog schema keys); a plan cannot be validated without the catalog.
- **Catalog stating its own digest.** Plans pin the catalog digest computed outside it; the
  catalog does not carry its own digest, so a mismatched copy is only caught by `plan check`.
- **Unresolved executions.** Nothing surfaces an `unresolved` execution to an operator after the
  answer; the journal expires after 30 days. A host hook or a management view may be needed.
- **Partial in the UI.** The React form shows the problem's title and detail and resends the same
  attempt; it does not list the steps to the user.
- **More than one action, and actions without key idempotency** (`transactional` effects): the
  protocol allows up to four steps and one transition; only one action per sequence was
  exercised end to end.
