# ADR-0022: Deny-only guard rules in feature plans, compiled through the reviewed build

- **Status:** accepted (reference slice: Installation Compliance on `job.beforeComplete`, two
  thresholds, FieldOps), confirmed by the owner on 2026-12-04; the predicate set and the nesting
  and rule limits stay tentative until another hook or feature shows what must change. The
  one-recipe-per-plan rule (decision 6, `plan.guard.mixed`) is superseded by ADR-0026, which
  builds both owner decisions below: pages and guards in one plan, and the provider evidence gate
- **Date:** 2026-12-04
- **Spec refs:** self-service plan §9 (M3: "two structurally different trusted plans compile with
  the same emitter. One exercises an action sequence and one a mandatory direct-API guard"),
  spec §4.3 (guards in the mutation transaction); ADR-0008, ADR-0015, ADR-0017, ADR-0018,
  ADR-0021

## Context

Feature plans (ADR-0015) describe pages, collections and action sequences as data; `eachform plan
build` lowers them to a declarative bundle that the build worker validates and passes through
(ADR-0017). Guards were still hand-written TypeScript (`examples/features/installation-compliance`)
compiled to Wasm by the build worker. M3 asks for a mandatory guard built from a plan, through the
same plan path as the action sequence, without a second lifecycle and without an interpreter in
the runtime.

The constraints are the guard ones: guest code is untrusted even when we generate it; a guard can
only deny and must fail closed; no clock, randomness, network or file system; the host owns
identity, authorization and the commit.

## Decision

1. **Plan data.** `FeaturePlanV1` gains `guards`: per hook, 1 to 8 rules
   `{ id, when?, require, deny { reasonCode, message } }`. A condition is one of
   `all`/`any` (1 to 8 conditions), `field` + exactly one of `equals` (string, integer, boolean),
   `atLeast`, `atMost`, `greaterThan`, `lessThan` (integers), `count` (array length) + one of the
   same four bounds, or `present` (neither missing nor null). Fields are JSON pointers into the
   hook input (`/job/valueCents`, at most 8 segments, no array indexes). A deny message may say
   `{count:<pointer>}`. `pages` may now be empty. Nothing else: no arithmetic, no string matching,
   no reads beyond the input, no allow rule.
2. **Semantics.** Rules run in order; an applying rule (no `when`, or `when` holds) whose
   `require` does not hold denies with its `deny`; the first denial wins; no denial allows. A
   missing field or a field of another type never satisfies a comparison, so a rule over a field
   the host did not send denies when it applies.
3. **Catalog.** A guard hook becomes authorable when the host opts it in on its registration
   (`catalog: { authorable: true, meaning }`, like resources and actions). The catalog carries the
   hook's typed input schema from the contract; an authorable hook needs no permission because a
   guard can only deny. The catalog version stays 2; the contract digest does not change.
4. **Checker.** `plan check` checks guards against the pinned catalog and contract with stable
   codes, a pointer and an "instead" hint: `plan.guard.unavailable` (not in the catalog or not
   authorable), `plan.guard.not_a_guard`, `plan.guard.field_unknown` (lists the input's fields),
   `plan.guard.condition_type`, `plan.guard.condition_value` (enum/const), `plan.guard.rule_id`,
   `plan.guard.condition_depth` (at most 4 levels), `plan.guard.message_placeholder`,
   `plan.guard.mixed` and `plan.empty`.
5. **Lowering: one reviewed evaluator, rules as data.** For a plan with guards, `plan build` writes
   a template source bundle: `feature.json` (the hook at `^<hook version>`, the plan's
   permissions), one generated `hooks/<hook-stem>.ts` per hook, and optionally the provider's
   acceptance cases (`--acceptance`). The generated file is two statements: an import of
   `defineRuleGuard` from the guest SDK and a call with the canonical JSON
   `{ protocol: 1, hook, plan: <plan digest>, rules }`. `defineRuleGuard` validates the data and
   wraps `evaluateRules`, a fixed set of deterministic predicates in the guest SDK. The build
   worker compiles it in its isolated container with the same Wasm recipe as a hand-written guard
   (`defineRuleGuard` runs at Wizer time, so malformed data fails the build), runs the acceptance
   cases on the module and checks reproducibility. The rest is unchanged: review, approval,
   installation, coordinated activation (ADR-0021), suspension and rollback.
6. **One recipe per plan, chosen by its parts.** A plan with guards is compiled; a plan with pages
   passes through declared; both are refused together (`plan.guard.mixed`). The choice reads only
   which plan members exist, never the feature name.
7. **Digest chain.** `plan build` prints the plan digest, the rule data digest per hook and the
   source digest, which equals the digest `eachform feature push` records. The artifact
   descriptor names that source and the toolchain (including the guest SDK digest), so the module
   digest covers the evaluator and the rule data together.

## Alternatives considered

- **A rule interpreter in the runtime** (rules as manifest data, evaluated natively): a second
  execution path with its own lifecycle, outside the Wasm sandbox and the build's acceptance
  stage. Refused by the slice brief and by ADR-0008's single sandbox boundary.
- **Generating TypeScript per rule** (the plan compiled to bespoke code): every plan would ship
  different code to review; with data in one evaluator, the program is identical across plans
  (tested) and only the reviewed data changes.
- **Pages and guards in one plan, one bundle**: needs a bundle that is both declared and compiled;
  deferred (one recipe per plan, `plan.guard.mixed`).
- **More predicates** (string patterns, arithmetic, dates): not needed by the reference rules;
  each one widens what an untrusted author can express.

## Consequences

- A provider offers a hook to plans with one flag; a plan author gets typed diagnostics over the
  hook's input and cannot express anything but bounded denials.
- The reference rule is data: the threshold, the photo count, the checklist and the job kind are
  plan values; a $2,500 refinement is a second plan with the same program.
- Each plan-built guard is a full QuickJS module (about 2.49 MB), like a hand-written one.
- The plan emitters are two back ends behind one front end: schema, checker, catalog pins, CLI and
  digests are shared; the page lowering and the guard lowering are separate modules. A plan
  cannot yet carry pages and a guard together.
- Deny messages are provider text in plan data (at most 300 characters) and reach end users.

## Owner decisions after the slice (2026-12-04)

1. **One plan may carry pages and guards.** Build this for the full Installation Compliance demo
   before the M5 validation suite is frozen: one approved revision binds both outputs (the
   declared pages and the compiled guard) under one artifact digest, and Studio shows the guard
   as active only after the coordinated rollout (ADR-0021) has completed for that revision.
   `plan.guard.mixed` is therefore temporary. M4's first authoring slice does not wait on this.
2. **`plan build` does not require guard test cases.** Authors can build and preview drafts
   without them. Before release approval, independent, provider-owned behavioural tests must pass
   against the exact artifact; author-supplied `--acceptance` cases do not count as that
   evidence. When a draft cannot be published, Studio explains which evidence is missing.
3. **This ADR stays "accepted (reference slice)"**: it describes what was proven. The condition
   set and limits stay provisional as above.

Not built in M3 slice 5. Both decisions are built by the pre-M5 Installation Compliance slice
(ADR-0026, `docs/phase0/m5-pre-installation-compliance.md`):

- (1): `plan.guard.mixed` is removed. A plan with pages and guards builds one artifact whose
  manifest pins the declared pages and the compiled guard. Studio shows a guard-bearing revision
  `active` only after the app reports the coordinated rollout open at that generation with that
  artifact; until then it shows `deploying` or `blocked`.
- (2): approving a guard-bearing artifact needs passing evidence from the provider's suite for
  each guarded hook, recorded by the build on exactly that artifact, for the current suite
  revision and the active contract. The author's `--acceptance` cases never count. Approved
  revisions are grandfathered.

## Verification

`docs/phase0/m3-slice5-plan-guards.md`: guard plan checks and lowering
(`packages/cli/src/plan/guard-plans.test.ts`), the evaluator (`packages/guest-sdk/src/rule.test.ts`),
the reference comparison against the hand-written guard
(`examples/features/installation-compliance/hooks/plan-reference.test.ts`), the page plans'
unchanged manifest digests (`reference-plans.test.ts`), both plans compiled by the build worker
with all acceptance cases passing reproducibly, and the managed two-runtime suite
(`tests/e2e/src/plan-guards.e2e.ts`).
