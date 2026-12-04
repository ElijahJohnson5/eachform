# M3 slice 5: the completion guard built from a feature plan

Branch `wp/m3-plan-guards`, on `c33cbd4` (`main`, after M3 slice 4). Not committed by the
implementing agent (the lead commits). Decision record:
[ADR-0022](../adr/0022-plan-built-guards.md). Date: 2026-12-04. Toolchain: as pinned in
`mise.toml`, `rust-toolchain.toml` and `Cargo.toml`; build-worker image rebuilt
(`sha256:621f90c094e800b3a5a661301143d063e672fcdba2c274b29a5b58fa73edd48c`).

## Investigation (time-boxed to 60 minutes)

Used about 10 minutes (20:21 to 20:31 UTC) before the evaluator was written. Read: the plan and
catalog schemas, the plan checker and lowering (`packages/cli/src/plan/`), the catalog derivation
(`packages/server-sdk/src/catalog.ts`), the hand-written guard and its acceptance cases, the
guest SDK's guard and bundle code, and the build worker's template recipe, compile and acceptance
stages (`crates/build-worker/src/{template.rs,pipeline/,compile.rs,acceptance.rs}`).

Outcome: the existing template recipe already compiles any TypeScript guard source the guest SDK
can bundle, runs acceptance cases on the module and checks reproducibility. A plan can therefore
become a guard without a runtime interpreter, a second lifecycle or a feature-specific compiler
branch: generate a source file that hands the rules, as data, to one reviewed evaluator in the
guest SDK. What was missing: the plan schema's `guards`, a catalog that offers a hook to plans,
the checker's diagnostics, the evaluator, and `plan build`'s guard output.

## The design as built

| Layer        | What                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protocol     | `feature-plan.schema.json`: `guards` (per hook, 1 to 8 rules `{id, when?, require, deny{reasonCode, message ≤ 300}}`), conditions `all`/`any` (1 to 8), `field` + one of `equals`/`atLeast`/`atMost`/`greaterThan`/`lessThan`, `count` + one bound, `present`; pointers `^(/[A-Za-z][A-Za-z0-9_]*){1,8}$`; `pages` may be empty. Rust `types/plan_guards.rs`, generated TS. Fixtures: 1 valid, 3 invalid. |
| Catalog      | A hook registration may say `catalog: {authorable: true, meaning}`; the catalog carries the input schema; an authorable hook needs no permission (deny-only). FieldOps opts `job.beforeComplete` in. Catalog version stays 2; the contract digest is unchanged; the catalog digest is now `sha256:91cdc2a5…a6f3e221` and the page plans are re-pinned.                                                    |
| Checker      | `packages/cli/src/plan/check-guards.ts`: `plan.empty`, `plan.guard.mixed`, `plan.guard.unavailable`, `plan.guard.not_a_guard`, `plan.guard.rule_id`, `plan.guard.field_unknown`, `plan.guard.condition_type`, `plan.guard.condition_value`, `plan.guard.condition_depth` (4 levels), `plan.guard.message_placeholder`, each with a pointer and an "instead".                                              |
| Evaluator    | `packages/guest-sdk/src/rule.ts`: `defineRuleGuard(data)` validates the rule data and wraps `evaluateRules` in `defineGuard`. Ordered rules, first applying unmet rule denies, no denial allows; missing or mistyped fields never satisfy; `{count:<pointer>}` in messages. ES2020, no clock, randomness or I/O. Added to the SDK files the build bundles (`build/bundle.ts`).                            |
| Lowering     | `packages/cli/src/plan/guard-lower.ts`: a template source bundle — `feature.json` (hook at `^1.0.0`, the plan's permissions), `hooks/job-before-complete.ts` (`import { defineRuleGuard } from '@eachform/guest'` and one call with canonical JSON `{protocol: 1, hook, plan: <plan digest>, rules}`), and `tests/acceptance.json` from `--acceptance`. Prints the plan, rule and source digests.         |
| Recipes      | Chosen by the plan's parts, never by name: guards → compiled template bundle; pages/collections → declarative bundle (unchanged). Both together → `plan.guard.mixed`.                                                                                                                                                                                                                                     |
| Build worker | Unchanged code. The image is rebuilt so its baked guest SDK has `rule.ts`. The plan-built guard is compiled, tested and checked for reproducibility like a hand-written one.                                                                                                                                                                                                                              |
| E2E          | `tests/e2e/src/plan-guards.e2e.ts` (steps in `src/plan-guards/`) on slice 4's two-runtime stack, now parametrized by state directory, control database (`eachform_control_e2e_plan_guards`) and runtime key id (`guard-rollout/stack.ts`, behavior-preserving for slice 4).                                                                                                                               |

Host authorization stays authoritative: the guard runs after FieldOps has authorized the actor,
inside the completion transaction, and can only deny. The input is validated against the hook's
input schema by the server SDK and the runtime before any guard runs.

## The plans

| Plan                                                           | Feature version | Threshold | Plan digest                                                               | Rules digest (`job.beforeComplete`)                                       | Source digest (= `feature push`)                                          |
| -------------------------------------------------------------- | --------------- | --------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `eachform/plans/guards/installation-compliance.plan.json`      | 2.0.0           | > $5,000  | `sha256:96812b6daa46dbec4976be0cb3f2f765fc4928b04a11e154fb8de3b6a4a59cb4` | `sha256:70e547f1c16fb990e4a1c1e2a79d8c45d2bce251f4350a5751375787dc6230e0` | `sha256:7528217507026bfa407c5e79cc8d94f011b69bd37b99cc471c5f39e8583823b0` |
| `eachform/plans/guards/installation-compliance-2500.plan.json` | 2.1.0           | > $2,500  | `sha256:43d1ab974d03294bc188334a21acbac8e8f791f55589d0f09bdcbf27e40dcdd7` | `sha256:f538fa6c8d91adfec33935e3dd5b3a77fddc6c64190fd7185d6c3edbec209deb` | `sha256:2d65fe80cc33141e2618c59e3eb64f6ba00ebf902ad07fdc3c87b8080d74b852` |

Rules (both plans; only the threshold and its message differ): a commercial job needs at least 3
verified photos (`3 verified photos required, {count:/evidence/verifiedPhotoRefs} provided`) and a
complete checklist (`installation checklist must be complete`); a commercial job whose
`valueCents` is greater than the threshold also needs a present, approving supervisor decision
(`supervisor approval required for commercial jobs over $5,000` / `$2,500`). Standard jobs are not
checked. Permissions: none. Acceptance cases: `installation-compliance.acceptance.json` (30: the 8
hand-written acceptance cases and the 22 shared guard fixtures), `-2500.acceptance.json` (26:
commercial at 249,999 / 250,000 / 250,001 / 500,000 cents with 6 evidence/approval combinations,
standard at 250,001 and 900,000).

Build worker, local (`eachform-build-worker build --src <plan build out> --contract …`, image
above): both succeeded, validate/compile/test succeeded, reproducible, no diagnostics.

| Plan  | Tests     | Manifest digest                                                           | Module (`hooks/job-before-complete.wasm`)                                           | Toolchain guest SDK                                                       |
| ----- | --------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| $5000 | 30 passed | `sha256:d67a1e565e85cc588778f49860b265ae6551ee54aca64c46ee6389ff6f7a4bac` | `sha256:3c948475845ea29154fe573ed5baeac88b26b69a08422bd1b0905a560c2d7b1a` (2493850) | `sha256:252fbf2c67d88626cc96ca14440ee51543abc6f46774fef16400ec5ac65b18af` |
| $2500 | 26 passed | `sha256:be5c9a167adc78e23ffd0d047ac7accbf4112c9b5ac8e9eb294447cf3b1f707a` | `sha256:f4968d16e25397425dae441e5c1716e020266ec3d8cf69d66c18c1f5164901e2` (2493865) | same                                                                      |

Artifact (descriptor) digests differ between builds because the descriptor names the build (the
focused managed run, the full `e2e:managed` run and the local builds each have their own); the
source, manifest and module digests are the same in every run.

### Page plans: byte-identical lowering

Before (HEAD catalog and plans) and after (new catalog, re-pinned plans), `plan check --json` and
`plan build` of the three page plans: identical diagnostics (scheduled-jobs keeps its warning
`plan.binding.optional_context` at `/pages/job-summary/view/source/input/jobId`), identical logs and
all 15 bundle files byte-identical. Manifest digests (now asserted in `reference-plans.test.ts`):

| Plan                    | Manifest digest (before = after)                                          |
| ----------------------- | ------------------------------------------------------------------------- |
| customer-issue-tracking | `sha256:2ebe052c9b76ebf17eadb06937e394dd7bf6025d09689a9a652037af29088c96` |
| equipment-management    | `sha256:8dd766649bf079cc761960dfad8a7b0789974230b87ea8e5d5e0e5c6eb7bdffe` |
| scheduled-jobs          | `sha256:1cdba96815b4e24557da52ecb4ddb4497cbda1268a34e465802ca17b0068104e` |

## Reference comparison

The hand-written guard (`examples/features/installation-compliance/hooks/before-complete.ts`) stays
as the independent reference. `hooks/plan-reference.test.ts` runs both on the same envelopes and
compares the serialized results (`allowed`, `reasonCode`, `message`):

| Cases                                                                                                                                            | Count | Result                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Shared guard fixtures (`protocol/fixtures/guards/installation-compliance.json`)                                                                  | 22    | identical                                                                                                                            |
| Matrix: 0 / 499,999 / 500,000 / 500,001 / 2^53−1 cents × commercial, standard × 0, 2, 3 photos × checklist on/off × approval null/false/true     | 180   | identical                                                                                                                            |
| $2,500 plan on the matrix at 249,999 … 500,001 cents                                                                                             | 216   | 6 differ, all intended: commercial, 250,001 to 500,000 cents, evidence complete, no approving supervisor → denied (reference allows) |
| Build worker acceptance on the compiled modules (hand-written cases plus the shared fixtures; the $2,500 cases)                                  | 30/26 | all passed                                                                                                                           |
| Managed e2e through the REST API: 499,999 and 500,000 complete without approval; 500,001 denied until approved; approval without evidence denied | 4     | as the reference                                                                                                                     |

Deliberate difference, outside the hook's input schema only: for an input the schema refuses
(`evidence` missing, `checklistComplete` not a boolean, `valueCents` not an integer), the
hand-written code may throw (the guard traps: unavailable) or coerce, while the evaluator treats a
mistyped field as unmet. Both the server SDK and the runtime validate the input against the hook's
input schema before a guard runs, so neither path is reachable in a deployment.

## Generations (managed e2e run)

From the run of `mise run e2e:managed -- src/plan-guards.e2e.ts` (fresh control database: the
environment starts at generation 1; the contract activation is generation 1).

| Step                                                                     | Generation | Guard set member (artifact)                                               |
| ------------------------------------------------------------------------ | ---------- | ------------------------------------------------------------------------- |
| P5: the $5,000 plan (2.0.0) staged, installed, both attest, activated    | 2          | `sha256:0bf39a1b5d214149a7e862b9fb06ebfbe364e50eba7760096e0f4656c0a1a278` |
| P2: the $2,500 plan (2.1.0) staged; b held; refused; released; activated | 3          | `sha256:d8a666a58930d87c0abffefa90b0226c74f96cfa5aa68015173dfa756bda9fd2` |
| Management down: kill switch on both runtimes, `suspend`                 | 3          | (suspended)                                                               |
| Rollback to P5                                                           | 4          | `sha256:0bf39a1b5d214149a7e862b9fb06ebfbe364e50eba7760096e0f4656c0a1a278` |

In the full `mise run e2e:managed` run the generations were the same (2, 3, 4) with artifacts
`sha256:17d84aa4d1ab67d604c9397174f4934c609fa6ad6c05f4d4a75b03662c216ce6` (P5) and
`sha256:2042ac66ea5e0395eeb7a93953f2d677e6730291993aeadb5a9e85c302b24a18` (P2).

Rollback target: the earlier rule, the $5,000 plan, as a new generation (4 > 3) through stage,
`eachform rollback`, lifting the deny, both attest, activate. It is the natural "undo" of a
refinement that misfires (scenario c suspends because the $2,500 rule blocks jobs), it needs no
grant or collection (so management's rollback keeps the same, empty grants), and it is the plan
whose behavior the reference comparison pins; a $3,000 job completes again without approval.

Refusals, verbatim from that run:

```text
above $5,000 without approval: supervisor approval required for commercial jobs over $5,000
no evidence:                   3 verified photos required, 0 provided
stale runtime:                 a: instance rt-18b5104b44432683cee4314187a3d62a boot 46ec7158ac874e81e28a1ecb36115518 generation 3 lease 1796503358: ready
                               b: refused: generation 2 is older than the required 3
                               state: staging
blocked rollout:               activation of generation 3 refused: b has not attested readiness
                               state: blocked
$3,000 under the refined rule: supervisor approval required for commercial jobs over $2,500
suspended:                     Job completion is suspended for this organization by an administrator.
kill switch:                   a: refused: the kill switch denies the hook on this member
                               b: refused: the kill switch denies the hook on this member
                               state: suspended
stale receipt:                 refused: generation 3 is older than the required 4
```

`plan check` diagnostics, verbatim (a variant of the $5,000 plan with `count` on `/job/kind`,
`equals: "industrial"`, an unknown field and `greaterThan` on a string; then the same rules on
`job.beforeCancel`):

```text
error plan.guard.condition_type at /guards/job.beforeComplete/rules/0/require/atLeast: `/job/kind` is string, but `count` needs an array
  instead: Compare the field itself (`all`/`any` of conditions, `field` with one of `equals`, `atLeast`, `atMost`, `greaterThan`, `lessThan`, `count` (array length) with one of the same, or `present`).
error plan.guard.condition_value at /guards/job.beforeComplete/rules/1/when/equals: `/job/kind` is never "industrial"
  instead: Use one of: "commercial", "standard".
error plan.guard.field_unknown at /guards/job.beforeComplete/rules/1/require/field: `/evidence/checklistDone` is not a field of the `job.beforeComplete` input
  instead: Point at one of its fields: `/evidence`, `/evidence/checklistComplete`, `/evidence/supervisorApproval`, `/evidence/supervisorApproval/approved`, `/evidence/supervisorApproval/approverId`, `/evidence/verifiedPhotoRefs`, `/job`, `/job/id`, `/job/kind`, `/job/status`, `/job/valueCents`.
error plan.guard.condition_type at /guards/job.beforeComplete/rules/2/require/greaterThan: `/job/kind` is string, but `greaterThan` needs a number
  instead: Use `equals` for strings and booleans.
error: the plan has errors (see above)

error plan.guard.unavailable at /guards/job.beforeCancel: the catalog has no hook `job.beforeCancel`
  instead: Use an authorable hook: `job.beforeComplete`.
error: the plan has errors (see above)
```

A hook the host has not opted in: `hook \`job.beforeComplete\` is not offered to feature plans
(the host has not offered it to feature authoring)`(tested in`guard-plans.test.ts`).

## Was the shared builder used by both plans?

Partly, and stated plainly: Customer Issue Tracking and Installation Compliance go through the
**same plan front end** — one schema, `eachform plan check` with the same checker and catalog/
contract pins, `eachform plan build`, the same digest printing, `feature push`, the build worker,
approval and installation. They do **not** go through the same lowering back end: the action
sequence is lowered by `lower.ts` to a declarative bundle that the build worker passes through
(ADR-0017); the guard is lowered by `guard-lower.ts` to a source bundle that the build worker
compiles. The recipe is selected by which plan members exist (`guards` versus `pages`/
`collections`), not by the feature. "Two structurally different plans compile with the same
emitter" is therefore demonstrated for the front end and the publication path, not for a single
lowering module.

## Demo

```sh
mise run infra:up && mise run build-worker:image
mise run e2e:managed -- src/plan-guards.e2e.ts      # the whole flow, scripted
```

By hand (paths relative to `apps/reference-field-service/eachform`):

1. `eachform plan check plans/guards/installation-compliance.plan.json --catalog contracts/fieldservice.catalog.json --contract contracts/fieldservice.contract.json`
2. `eachform plan build … --acceptance plans/guards/installation-compliance.acceptance.json --out /tmp/ic`
   prints `plan`, `rules job.beforeComplete` and `source` digests.
3. `eachform feature push /tmp/ic --app fieldservice` (the recorded source digest equals step 2's),
   `eachform build start … --feature installation-compliance --revision <n> --wait`,
   `eachform release approve <build> --digest <artifact> --trust-root …`.
4. Slice 4's rollout: `pnpm guard-rollout stage --tenant tenant-a --generation <n> --guard installation-compliance=<artifact>`,
   `eachform install tenant-a installation-compliance --artifact <artifact> …` (no grants),
   `pnpm guard-rollout attest`, `activate`.
5. Repeat 1 to 4 with `installation-compliance-2500` for the refinement; suspend and roll back as
   in slice 4.

## One-time changes

- Host (FieldOps): `catalog: {authorable: true, meaning}` on the `job.beforeComplete` registration;
  catalog regenerated; page plans re-pinned. No migration.
- Build worker image: rebuild (`mise run build-worker:image`) so the baked guest SDK contains
  `rule.ts`. The guest SDK digest in every new build's toolchain changes (hand-written guards
  included); existing artifacts are unaffected.
- Root config: the `e2e:managed` description and comment in `mise.toml` list slice 5 and
  `eachform_control_e2e_plan_guards`, and `e2e:managed` now depends on `build-worker:image`
  (made by the lead in `fd49c31`: with an image older than this slice the generated guard's
  import of `defineRuleGuard` cannot resolve).

## Commits

On `wp/m3-plan-guards` (from `c33cbd4`), oldest first:

| Commit    | What                                                                                 |
| --------- | ------------------------------------------------------------------------------------ |
| `f5d914f` | Protocol: deny-only guard rules in feature plans (schemas, Rust/TS types, fixtures)  |
| `9141fc5` | Guest SDK: `defineRuleGuard`, the one reviewed rule evaluator                        |
| `88f54df` | Server SDK: opted-in guard hooks in the capability catalog                           |
| `2724343` | FieldOps: offers `job.beforeComplete`; catalog re-exported, page plans re-pinned     |
| `ff5acca` | Fixtures: Installation Compliance guard plans ($5,000 and $2,500)                    |
| `962ee41` | CLI: `plan check` / `plan build` for guard plans                                     |
| `f1ab1a5` | Test: plan-built guards against the hand-written reference                           |
| `8b0c7ae` | Refactor (behaviour-preserving): `StackOptions` for the two-runtime guard stack      |
| `fd49c31` | E2E: plan-built guard across two runtimes; `e2e:managed` depends on the worker image |

## Verification (exact commands, exit status)

Run strictly one after another (infra up). Logs under the agent's scratchpad.

| Command                                                                                                                    | Exit | Result                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm exec vitest run packages/cli packages/server-sdk/src/catalog.test.ts packages/guest-sdk`                             | 1    | outside mise: `review-build.test.ts` and `toolchain.test.ts` need `EACHFORM_GUEST_EXTISM_JS_DIR` (set by mise); every other test passed. Not a regression (the same suites pass in `mise run check`)                                                                                      |
| `pnpm exec vitest run examples/features/installation-compliance packages/cli/src/plan packages/guest-sdk/src/rule.test.ts` | 0    | 10 files, 597 tests passed                                                                                                                                                                                                                                                                |
| `mise run ts:typecheck`, `mise run ts:lint`                                                                                | 0    | after fixing a `checkRules` typing error in `rule.ts`, `consistent-function-scoping`, `no-conditional-expect`, `no-unsafe-type-assertion` and `no-map-spread` findings in the new tests and `check-guards.ts`                                                                             |
| `mise run build-worker:image`                                                                                              | 0    | image `sha256:621f90c0…d48c`                                                                                                                                                                                                                                                              |
| `mise run stack:binaries`                                                                                                  | 0    |                                                                                                                                                                                                                                                                                           |
| `eachform-build-worker build` on both plan builds                                                                          | 0, 0 | 30/30 and 26/26 acceptance cases passed, reproducible                                                                                                                                                                                                                                     |
| `mise run e2e:managed -- src/plan-guards.e2e.ts`                                                                           | 0    | 4 passed (70 s), first run                                                                                                                                                                                                                                                                |
| `mise run management:test`                                                                                                 | 0    | 154 tests run: 154 passed                                                                                                                                                                                                                                                                 |
| `mise run refapp:test`                                                                                                     | 0    | 19 files, 133 tests passed                                                                                                                                                                                                                                                                |
| `mise run e2e`                                                                                                             | 0    | 10 files, 77 tests passed                                                                                                                                                                                                                                                                 |
| `mise run e2e:managed`                                                                                                     | 0    | 7 files, 46 tests passed (42 before plus 4), first run, no retry needed (501 s)                                                                                                                                                                                                           |
| `mise run onboarding:smoke`                                                                                                | 0    | prepared mode, 7 smoke checks, 8 negative checks                                                                                                                                                                                                                                          |
| `mise run --continue-on-error check`                                                                                       | 1    | only `ts:fmt`, on `docs/eachform-self-service-implementation-plan.md` and `docs/plans/Final-implementation-plan-review.md` (untracked, not formatted by this slice); `ts:test` 3806 passed, 109 skipped; `rust:test` 383 passed; `rust:test-protocol-features` 70 passed; all else passed |

## Lead gate before merge (`3d73115`, clean clone, sequential)

| Command                                  | Exit | Result                                                                                                                                                                        |
| ---------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise run check` (1st)                   | 100  | 1 of 383 Rust tests failed: `runtime_connections::the_oldest_unauthenticated_connection_makes_room` ("the oldest unauthenticated connection was not closed"), 37 s under load |
| `cargo nextest … runtime_connections` ×5 | 0    | 6/6 each, about 5.6 s; the runtime crate is unchanged by this slice                                                                                                           |
| `mise run check` (2nd)                   | 0    | ts:test 3806 passed, rust:test 383 passed, protocol features 70                                                                                                               |
| `mise run onboarding:smoke`              | 0    |                                                                                                                                                                               |
| `mise run refapp:test`                   | 0    | 133 passed                                                                                                                                                                    |
| `mise run management:test`               | 0    | 154 passed                                                                                                                                                                    |
| `mise run e2e`                           | 0    | 77 passed                                                                                                                                                                     |
| `mise run e2e:managed`                   | 0    | 46 passed (first run)                                                                                                                                                         |

The connection test's eviction check is timing-sensitive under full-gate load; recorded as a
flake, not fixed here.

## Files over 500 lines

- `packages/server-sdk/src/catalog.ts`: 557 → 558 (one line: hooks join navigation as needing no
  permission). Splitting it is a separate, behavior-preserving change, not made here.
- `protocol/README.md` (documentation) and `mise.toml` (root config) were already over 500.
- `packages/cli/src/cli.ts` went from 505 to 497: the plan subcommands' dispatch moved into
  `planCommand` in `plan/commands.ts`.

## Remaining M3 exit gaps

- **One emitter, not demonstrated.** The front end and the publication path are shared; the
  lowering is two modules (`lower.ts`, `guard-lower.ts`) and a plan cannot carry pages and a guard
  together (`plan.guard.mixed`). A single bundle that is both declared and compiled is not built.
  Owner decision (2026-12-04, ADR-0022): build it for the full Installation Compliance demo
  before the M5 validation suite is frozen; one approved revision binds pages and guard, and
  Studio shows the guard active only after the coordinated rollout completes.
- **One authorable hook.** Only FieldOps' `job.beforeComplete` is offered to plans; no other host
  hook has been opted in or tested.
- **Acceptance cases are hand-written.** The provider writes `*.acceptance.json`; nothing derives
  boundary cases from the rules, and `plan build` does not require them. Owner decision
  (2026-12-04, ADR-0022): keep it that way for drafts; release approval instead requires
  independent, provider-owned behavioural tests passing against the exact artifact, and Studio
  explains which evidence is missing (not built yet).
- **No Studio or Console authoring of guards.** Plans are files; Studio's fixture flow (slice 3)
  and Console do not show guard rules, their diff or the rule digest.
- **Predicate set and limits are tentative** (8 rules, depth 4, integers only, no string
  matching or dates); the deny message is provider text shown to end users unchanged.
- **Module size.** Every plan-built guard is a full QuickJS module (~2.49 MB) although only the
  rule data differs.
- **Build-worker image freshness**: `e2e:managed` rebuilds the image first, but nothing checks
  a deployed build worker's guest SDK digest against the repository's.
- Slice 4's gaps remain: rollout is an operator CLI, static fleet membership, tentative
  readiness and receipt defaults, manual re-attestation after a restart.
