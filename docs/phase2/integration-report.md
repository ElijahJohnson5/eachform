# Phase 2 integration report: feature storage, an action and a form in the reference app

**Date:** 2026-12-03 · **Work package:** P2-E · **Branch:** `wp/p2e-integration` (from `main` at
`0c0768d`) · **Baseline:** `ref-app-baseline`, and the Phase 1 integration after DX1
([phase1 report §8](../phase1/integration-report.md#8-after-dx1)) · **Spec:** §4.4, §4.5, §5.4,
§5.5, §12, §14 Phase 2

**Result.** The Phase 2 exit gate passes in the reference app: a manually built bundle with UI,
data and a guard works end to end. The `installation-compliance` feature (1.1.0) shows an
inspection checklist form in the job sidebar; the SDK stores its answers in the app's own Postgres
(`adaptive.feature_storage`); submitting it calls the host action `jobs.recordInspection`, which
writes the app's authoritative checklist record under the job row lock. The guard is unchanged and
still decides from host records only; a stored record with every answer `true` does not let a job
complete. Tenant B is unaffected. `mise run e2e`: 43 tests (11 new in `checklist.e2e.ts`), green
three times in a row against the runtime binary and twice against its container.

The integration cost **57 handwritten glue code lines** in the app's production code (storage
about 20, the action and its slot allowlist about 37), plus 111 lines of host form adapters
(excluded from the §4.4 metric, as in Phase 1) and 133 lines of host business logic (the
inspection service, the access rule and an audit log). Glue in the app is now 258 code lines
(Phase 1 after DX1: 203).

**Who integrated.** An AI coding agent with the repository, its docs and the SDK sources in
context, as in Phase 1. Times are that agent's and say little about a human's (§4.4 asks for an
external developer without coaching; still open). The useful signals are the steps, the errors
and where the docs were not enough.

## 1. Exit gate (docs/plans/phase2-plan.md, demo story)

All run against the real runtime (`target/debug/adaptive-runtime`, and the `adaptive-runtime:dev`
container with `E2E_RUNTIME=compose`) loaded with the app's config pinned to its contract and the
freshly built bundle, the built app under `next start` (three instances: correct key, wrong key,
runtime down), Postgres 18 for the app and its feature storage, and Chromium.

| Requirement                                                                              | Evidence (`tests/e2e/src/checklist.e2e.ts` unless noted)                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Technician fills and submits the checklist in the browser; record saved, reload shows it | "saves answers by keyboard…": three checkboxes and the notes field by keyboard (Space, Tab, Enter in the text field submits), `200`, "Saved."; `adaptive.feature_storage` holds `tenant-a/installation-compliance/inspections/r/<job>` version 1; after a reload all three boxes are checked and the notes are back                                                                                                                                                              |
| The action writes the host's checklist record                                            | Same test: `job_checklists` row by tech1, one `action_audit_events` row (`succeeded`, trigger `form`/`inspection`), the refreshed panel shows "Checklist complete" (from `jobs.get`), the host's Inspection card "Complete by …"                                                                                                                                                                                                                                                 |
| Guard now blocked only on the remaining evidence                                         | Same test: with 3 verified photos, the REST completion's first reason moves from `compliance.checklist_incomplete` to `compliance.supervisor_approval_missing`                                                                                                                                                                                                                                                                                                                   |
| Partial answers                                                                          | "keeps partial answers as a draft": stored, no checklist record, guard still `checklist_incomplete`                                                                                                                                                                                                                                                                                                                                                                              |
| Concurrent edit → 409 "changed elsewhere"                                                | "a concurrent edit…": supervisor saves first; the technician's stale form gets `409`, the alert "Someone else changed this record…", keeps the typed values until **Reload**, which shows the supervisor's answers; one action run in the audit                                                                                                                                                                                                                                  |
| Invalid notes length → 422 field error                                                   | "notes over 300 characters…": a modified client sends 301 characters (the browser caps at 300); `422`, the notes input gets `aria-invalid` and a described error, the alert "Check the highlighted fields.", focus on the field; nothing stored, no action run. See F2 for why the limit is 300, not 500                                                                                                                                                                         |
| Double click / replay → one action run, audit `replayed`                                 | "a double click sends one submit": one request, one record version, audit `succeeded`. "a retried submit whose answer was lost replays": the first attempt succeeds but its answer is replaced with a 503; the browser client retries the same body and key; audit `succeeded`, `replayed` (same key), one checklist record, record version 1                                                                                                                                    |
| Supervisor approval + photo verification + checklist → completion succeeds               | "completes once the supervisor verified…": checklist through the form (tech1), photo verification and approval through the job page (supervisor), "Complete job" → `completed`                                                                                                                                                                                                                                                                                                   |
| Stored answers alone never make the guard allow                                          | "stored answers alone never let the guard allow": a record with all three answers `true` is planted through the SDK's storage layer (no action); photos verified and approval given; the page shows the boxes checked next to "Checklist not complete", and "Complete job" is denied with "installation checklist must be complete" by the real WASM guard. Also `src/server/adaptive/inspection.db.test.ts` (guard input stays `checklistComplete: false` for a save-only form) |
| Technician not assigned → no panel, no write                                             | "another technician of the tenant…": the job page is a 404; a forged submit with that session is `404`; nothing stored, no audit row, no checklist record                                                                                                                                                                                                                                                                                                                        |
| Tenant B: no panel, completions unaffected; technician of another tenant cannot write    | "tenant B: no panel, no writes…": `{ panels: [] }`, no form; forged submits for its own job and for tenant A's job are `404`; nothing stored; the same kind of job completes (`200`). `slots.e2e.ts`, `browser.e2e.ts` (Phase 1) still pass                                                                                                                                                                                                                                      |
| Runtime down → panel absent, completion fails closed                                     | "runtime down…": the slot route answers `503`, the host page renders without the panel, "Complete job" shows "could not be checked", a submit is `503`, nothing stored                                                                                                                                                                                                                                                                                                           |
| Accessibility smoke                                                                      | Every control found by its label (`<label for>`), keyboard-only fill and submit, focus on the invalid field after a 422, alert/status roles for outcomes                                                                                                                                                                                                                                                                                                                         |
| Cross-tenant and hostile-runtime tests (§14)                                             | Covered by WP-P2R (`docs/phase2/security-review.md`); here: tenant isolation of records (`storedRecords()` only ever shows `tenant-a`), the Phase 1 hostile-runtime e2e (wrong key, hung runtime) unchanged and green                                                                                                                                                                                                                                                            |

## 2. What was built

| Part               | Where                                                                                                                                                                                                                                                                                                                             | Class        |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| Inspection service | `jobs/evidence.ts`: `recordInspection(actor, jobId, { panelsSecured, wiringChecked, labelsApplied })` writes the checklist record when all three are confirmed (same insert-only record, writer rule and job row lock as "Mark checklist complete"); `canRecordEvidence`; `canAccessJobEvidence(actor, jobId, 'read' \| 'write')` | host         |
| Audit log          | Migration `0004_action_audit.sql`, `audit/action-audit.ts` (`recordActionAudit`, `listActionAudit`)                                                                                                                                                                                                                               | host         |
| Feature storage    | Migration `0005_adaptive_feature_storage.sql` (exactly `postgresStorageSql({ schema: 'adaptive' })`, `PUBLIC` revoked), `storage: postgresStore(…)` and `onAudit` in `adaptive.ts`, seed and test reset clear the schema                                                                                                          | glue         |
| Action and slot    | `adaptive.action('jobs.recordInspection', …)` (permission `inspections.write`, `authorize` = `canRecordEvidence`, `run` = `recordInspection`), the slot's `actions` allowlist and permissions, `app/api/adaptive/submit/route.ts`                                                                                                 | glue         |
| Form adapters      | `src/ui/adaptive-components.tsx`: `Form`, `Checkbox`, `Input`, `Button`, `SubmitStatus` in the app's styles                                                                                                                                                                                                                       | adapters     |
| Installation       | `adaptive.local.json`: tenant A grants `inspections.write`, generation 2; `src/scripts/pin-runtime-config.ts` + `refapp:runtime-config` write `contractDigest`/`manifestDigest`                                                                                                                                                   | config, tool |
| Feature            | `examples/features/installation-compliance`: `storage.json` (`inspections`), the form in `ui/inspection-panel.json`, `requires.actions`, permissions, version 1.1.0; the bundle script copies, digests and checks the storage (`checkTreeStorage`)                                                                                | feature      |

Action input design: flat (`thenAction.input` maps fields to literals, `slot.*` or `form.*`; there
are no nested objects), and the three answers rather than a `complete` flag, so the **host**
decides what a complete inspection is. The notes stay in feature storage. The action never
withdraws a checklist record (evidence is insert-only), so unticking a box later changes only
the draft.

## 3. Steps, time and errors

Agent wall-clock, read from commit times (approximate). The whole branch took about 30 minutes
before the gate runs, reading the docs and SDK sources included (a few minutes; the agent reads
fast and had the repository in context).

| #   | Step                                                                          | Time    | Errors / surprises                                                                                                                                       |
| --- | ----------------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Host: `recordInspection`, tests (row lock, writers, never withdrawn)          | ~4 min  | Lint (function scoping in a test)                                                                                                                        |
| 2   | Host: audit table and writer                                                  | ~2 min  | `durationMs` is optional in `action-audit-event`: column nullable                                                                                        |
| 3   | Glue: storage (migration, adapter, `onAudit`)                                 | ~2 min  | F1 (pool at construction); `refapp:test` needs `sdk:build` first (F7)                                                                                    |
| 4   | Glue: action, slot allowlist, submit route, form adapters, contract re-export | ~3 min  | F3 (slot permissions); F12 (flat action input)                                                                                                           |
| 5   | Feature: storage, form, manifest, bundle script                               | ~3 min  | F5 (bundle script had no storage support)                                                                                                                |
| 6   | Config pins                                                                   | ~1 min  | F4 (pins can't be committed)                                                                                                                             |
| 7   | Glue tests with the fake runtime and real tree                                | ~3 min  | `APP_ORIGIN` from `.env` reaches the tests (F11)                                                                                                         |
| 8   | E2E exit gate                                                                 | ~12 min | F2 (a 501-character note is a 400, not a 422: limit lowered to 300), F8 (Playwright hang on a failed answer), F9 (planting a record needs SDK internals) |

## 4. Friction, by priority

| ID  | Friction                                                                                                                                                                                                                                                                                                                                                                 | Suggested fix                                                                                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F2  | The protocol refuses any submitted string over 500 characters at the schema stage, before the form's field check. A text field with `maxLength` 500 (the protocol maximum, and what the plan suggested for notes) can therefore never produce the per-field 422: an over-long value is a bare 400 and the UI shows "This could not be saved." with no field highlighted. | Map a too-long value of a known form field to `422 invalid_values` for that field, or document that a field must stay below 500 to get field errors. Here: `notes` is capped at 300 |
| F3  | Allowlisting an action on a slot requires its permission in the slot's `permissions`, which changes the exported contract and silently withholds the panel for every installation without the new grant. Nothing says whether that is a minor or major slot change (the slot stays 1.0.0 here)                                                                           | A contract-change rule (and a diagnostic when a runtime withholds a panel for a missing slot permission)                                                                            |
| F4  | Config pins (`contractDigest`, `manifestDigest`) can't be committed: the guard's WASM is not reproducible, so the manifest digest changes every build. Pinning has to be a build step; the app now carries a 34-line script                                                                                                                                              | Pin in the bundling/installation tooling (CLI, Phase 3 control plane)                                                                                                               |
| F1  | `postgresStore({ pool })` checks the pool at construction, but `next build` and the contract export import the server module without a database. The app passes a 4-line `{ query, connect }` wrapper that creates its pool on first use                                                                                                                                 | Accept `pool: () => Pool` (lazy) in `postgresStore`                                                                                                                                 |
| F5  | The example bundle script knew nothing about `storage` (copy, digest, `checkTreeStorage`); a feature author has to add it. ~25 lines                                                                                                                                                                                                                                     | A real bundler/CLI                                                                                                                                                                  |
| F9  | No public server-side API reads or writes feature records (support tooling, data fixes, tests). The e2e proof that stored answers alone don't decide anything imports `StorageService` from the SDK's source                                                                                                                                                             | A narrow, audited host API (`adaptive.records(context, feature)`) or a testing helper                                                                                               |
| F6  | The test reset and the seed must know the storage schema (drop/truncate `adaptive`), 2 lines                                                                                                                                                                                                                                                                             | Mention in the SDK's storage docs                                                                                                                                                   |
| F12 | `thenAction.input` is flat; an `items: {…}` object can't be mapped, so the action input is flat too                                                                                                                                                                                                                                                                      | Fine for now; document it next to action design                                                                                                                                     |
| F7  | (Pre-existing) `refapp:test`'s global setup imports `@adaptive/server/tls` from `dist`, so a fresh worktree fails until `mise run sdk:build`                                                                                                                                                                                                                             | Make `refapp:test` depend on `sdk:build`                                                                                                                                            |
| F11 | `.env`'s `APP_ORIGIN` reaches `refapp:test`, so a test that posts to the app's routes must read it (`process.env.APP_ORIGIN`) rather than assume `localhost:3000`                                                                                                                                                                                                        | Test-only                                                                                                                                                                           |
| F8  | (Test-only) Playwright's `response.json()` never resolves for a failed slot answer whose body the browser client dropped unread; the helper reads only 200 bodies                                                                                                                                                                                                        | None needed                                                                                                                                                                         |

What worked without friction: the SDK README's storage and action sections were enough to write
the glue without reading SDK sources; `authorize` reusing the app's own rule; the fake runtime
serving the feature's real tree and storage (`{ feature, panelId, tree, storage }`), which made
the whole submit path testable in the app's database tests; `checkTreeStorage` catching
tree/storage mismatches before the runtime; the React SDK's form behaviour (409, 422, retry with
the same key, focus) needed no host code beyond the adapters.

## 5. Effort: files and lines

Same method as the Phase 1 report §8: files under `apps/reference-field-service/`, lines that
exist in the tree at the end of this branch, attributed with `git blame` to the commit that wrote
them; "code" excludes blank and comment lines; README excluded. Glue and host logic never share a
commit. Phase 2 commits: glue = `b358712 4eb64cb b4ea3e8 b170665`, host = `f124b06 4271f6a
6577788`, tooling = `87a6a95`. The Phase 1 classes are §8's; on `main` the script reproduces §8's
203 glue and 493 host code lines exactly.

| Category                                                             | Phase 1 after DX1 (`main`) files / lines (code) | Added by Phase 2 files / lines (code) | Now (code) |
| -------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------- | ---------- |
| **(a) Adaptive glue, handwritten production code**                   | 12 / 271 (**203**)                              | 4 / 90 (**57**)                       | **258**    |
| (a) host component adapters (`adaptive-components.tsx`, not in §4.4) | 1 / 77 (70)                                     | 1 / 116 (111)                         | 181        |
| (a) config (`adaptive.local.json`)                                   | 4 / 29 (27)                                     | 1 / 6 (6)                             | 31         |
| (a) generated: exported contract                                     | 1 / 213                                         | 1 / 44                                | 255        |
| (a) tests                                                            | 4 / 275 (243)                                   | 3 / 231 (198)                         | 440        |
| (a') tooling: config pinning script                                  | n/a                                             | 1 / 46 (34)                           | 34         |
| **(b) host business logic**                                          | 16 / 605 (**493**)                              | 5 / 184 (**133**)                     | **616**    |
| (b) host tests                                                       | 3 / 416 (369)                                   | 2 / 171 (154)                         | 522        |

"Now" is less than the sum by the Phase 1 lines Phase 2 rewrote: 2 glue lines (an import, the
slot's permissions), 10 host lines (the checklist writer refactored into shared helpers).

Where the 57 glue code lines go:

| Part                                                                                                  | Code lines |
| ----------------------------------------------------------------------------------------------------- | ---------- |
| Storage: imports, `postgresStore` with the lazy pool, `onAudit` (in `adaptive.ts`)                    | ~11        |
| Storage DDL (migration 0005), seed truncation                                                         | 8          |
| Action `jobs.recordInspection`: input/output schemas (~20), `authorize`/`run` (~6), registration (~4) | ~30        |
| Permission `inspections.write`, slot permissions and `actions` allowlist                              | ~4         |
| Submit route                                                                                          | 4          |

Host logic (133): the inspection service, its shared checklist helpers and the access rules (54),
the audit table, Drizzle schema and writer/reader (78), one seed line.

Outside the app: the feature (`storage.json` 36 lines, the form +166 net lines of UI tree JSON,
manifest +13, bundle script +27), the e2e exit gate (`checklist.e2e.ts` 425, helpers +105),
4 lines of mise tasks.

### Against the §4.4 budgets

| Tier / metric                                   | Target (fresh developer) | Here                                                                                                                                                                                           |
| ----------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2: one action and persisted feature form        | 1–2 hours                | ~6 min agent time for the glue (steps 3, 4, 6), ~6 min for the host logic it calls, plus reading. For a human, the docs held up; F1, F2 and F3 are where one would get stuck                   |
| Glue lines for Tier 2                           | (no number in §4.4)      | **57** code lines; about half is the action's input/output schemas, which are the vendor's product surface rather than plumbing                                                                |
| Glue lines for slot + resource + guard (< 100)  | aspirational             | Unchanged by Phase 2: still ~201 of §8's 203                                                                                                                                                   |
| New infrastructure for storage (ADR-0011 claim) | none                     | **None**: one table in a new schema of the existing database, one migration, the existing pool. A production deployment adds a restricted role and a second pool (documented, not done in dev) |

## 6. Storage configuration chosen for development

- Postgres adapter on the **app's own pool and role** (`fieldservice`), schema `adaptive`, table
  `feature_storage`, created by the app's migration runner (migration 0005, the SDK's DDL
  verbatim; a test checks it stays verbatim). `PUBLIC` loses its rights on the schema.
- Production advice, documented in the migration and the app README but not applied in dev: a
  login role with only `USAGE` on `adaptive` and DML on the table, a second pool for it, and the
  table created by the migration role. Dev skips it to avoid a second credential in `.env`;
  tenant scoping is enforced by the SDK either way.
- The seed and the test reset clear `adaptive.feature_storage` (records, schema registry and
  stored action results) with the rest of the demo data.

## 7. SDK, runtime and protocol changes

None. Everything used is on `main` as of `0c0768d`.

## 8. Integration notes for the WP-P2R fixes (H6)

The security review (merged after this branch started) changes four things the app will need to
follow; the app is prepared where it can be:

1. **No `pattern` in record schemas.** The `inspections` collection uses only types, `maxLength`
   and booleans.
2. **Record access needs a host authorization hook on the slot** (denied by default). The rule is
   ready as host logic: `canAccessJobEvidence(actor, recordId, 'read' | 'write')` (the record id
   is the job id): read when the actor can see the job, write when they can and it is open. Wiring
   it is one line in the slot registration once the API exists. Today the panel is already gated
   by `jobs.get` on the same id (review finding 2's mitigation), which the e2e tests exercise.
3. **Collections need an explicit per-installation grant** in the local config: tenant A's
   installation will list `inspections`.
4. **The submit route runs the render gate before value validation.** No change for legitimate
   users; the 422 test sends a modified value from a user who can see the job, so it should still
   get the field error.

## 9. Limitations

- Integrated by an agent that had read the SDK and protocol docs; no external developer yet.
- One action, one collection, one form, one tenant with the feature. Buttons, selects, lists and
  number inputs are covered by the SDK and `phase2.e2e.ts`, not by the reference app.
- The action and the record write are not atomic (by design, SDK README "Ordering and
  failure"): a record can be saved while the action fails; it then stays a draft, which the
  guard ignores.
- Rolling the feature back, an additive collection change and restoring records (spec §12
  acceptance) are covered by the SDK's storage tests, not end to end in the app.
- The production storage role is documented, not exercised.
- Runtime outage still fails completions closed for tenant B too (Phase 1 §7, open).

## 10. Gates (own stack: Postgres 54430, S3 8430, Redis 63810)

Run on the final code of this branch:

| Gate                               | Result                                                                                                                                                                                                                                             |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise run check`                   | Green (2329 TS tests). **Flaky:** 2 of 3 runs failed one `packages/server-sdk/src/warm-up.test.ts` timing test (a different one each time) while the machine's load average was 17–57 from other work; the file passes 3/3 alone. Not touched here |
| `mise run refapp:test`             | 107 tests                                                                                                                                                                                                                                          |
| `mise run storage:test`            | 160 tests                                                                                                                                                                                                                                          |
| `mise run management:test`         | 28 tests                                                                                                                                                                                                                                           |
| `mise run tls:check`               | 11 tests                                                                                                                                                                                                                                           |
| `mise run e2e` (runtime binary)    | 43 tests, 3 of 3 runs green (~19 s each)                                                                                                                                                                                                           |
| `E2E_RUNTIME=compose mise run e2e` | 43 tests, 2 of 2 runs green (~22 s each), after `mise run runtime:image`                                                                                                                                                                           |
| `mise run demo:phase0`             | All outcomes as expected                                                                                                                                                                                                                           |
