# Pre-M5: Installation Compliance in one plan, gated on provider evidence

Branch `wp/m5-pre-installation-compliance`, from `5fe9128` (`main`, after M4 slice 3). The
implementing agent did not commit; the lead commits. Decision record:
[ADR-0026](../adr/0026-mixed-plans-and-provider-evidence.md), which builds both owner decisions
of [ADR-0022](../adr/0022-plan-built-guards.md). Date: 2026-12-04.

Toolchain: as pinned in `mise.toml`, `rust-toolchain.toml` and `Cargo.toml`. The build-worker
image was rebuilt by `e2e:managed`'s dependency
(`sha256:ac2d9cb0b0f95de4cbdb37057769a993743fe86220fd6aed2c24336fece866c8`).

## The design as built

| Layer             | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plan check, build | `plan.guard.mixed` is removed. In a plan with guards and pages (or collections), the guard lowering adds the page lowering's output unchanged: the template `feature.json` carries `pages` (pinned by digest), the declared `requires` and permissions, and `storage: "storage.json"`. The page trees and `storage.json` are bundle files. `plan build` prints the plan, rule, page, storage and source digests. Plans with only guards or only pages produce the same bytes as before (`mixed-plans.test.ts`, `reference-plans.test.ts`).                                                  |
| Catalog           | FieldOps offers `jobs.recordInspection` to plans (`catalog.authorable`, meaning, effect, roles; permission `inspections.write`) and adds it to `custom.page`'s actions, so a plan's checklist workflow records the app's own checklist, which the guard reads. Catalog `d2634baa…8c35` becomes `66790545…2ddc`. The contract `f492ce49…8869` is unchanged. Every committed plan is re-pinned, and their page manifests are unchanged.                                                                                                                                                       |
| Fixture           | `apps/reference-field-service/eachform/plans/compliance/installation-compliance.plan.json` (C5, 3.0.0: the outstanding-inspections list, the job-inspection page with "request an inspection", the record-inspection page whose action view moves the record to `recorded` and runs `jobs.recordInspection`, and the $5,000 rules). `installation-compliance-2500.plan.json` (C2, 3.1.0: the same pages with the $2,500 rules). Preview fixtures: `previews/installation-compliance.preview.json`. Provider suites: `suites/installation-compliance-{5000,2500}.suite.json`, 20 cases each. |
| Protocol          | `build-lease.suites` (≤ 4 `{hook, revision, digest, fixtures}`); `build-report.evidence` (≤ 4 `{hook, revision, digest, tests}`); `approve-request.evidence` (≤ 4 digests). The build-lease pre-parse limit goes from 2688 KiB to 2944 KiB. Rust types, generated TS, 3 valid and 2 invalid fixtures (215 fixture digests).                                                                                                                                                                                                                                                                 |
| Build worker      | `Template::parse` accepts `pages` (each `pages/<name>.json`, present, canonicalized into the artifact). `evidence.rs` verifies each leased suite's digest, decodes it (guard cases of one hook only) and runs the suites of guarded hooks on the compiled module after the test stage. Evidence never fails a build. An unusable suite gives an empty entry and `evidence.suite_invalid`. Local: `eachform-build-worker build --suite <file> --suite-revision <n>`.                                                                                                                         |
| Management        | Migration `2026_12_09_000000_create_guard_evidence_tables` (append-only `guard_suites`, `guard_evidence`, `guard_rollouts`). Routes: `POST/GET /apps/{app}/features/{feature}/suites`, `GET /builds/{id}/evidence`, `POST /apps/{app}/environments/{env}/guard-rollouts`. `guard_evidence::require` runs inside `releases::approve` after the already-approved return. Build requests rebuild a succeeded draft whose artifact did not run the current suites. Publication status adds the `blocked` state, plus `evidence` and `guards` on the view.                                       |
| CLI               | `suite push`, `suite list`, `evidence show`, `guard-rollout report`; `--evidence` on `release approve` and `publication approve`. Approval refusals print `refused: <message> (<code>)`, and a server message is kept up to 1200 characters (was 300).                                                                                                                                                                                                                                                                                                                                      |
| SDK, refapp       | The Studio relay passes `blocked`, `evidence` and `guards` through unchanged (test). The Studio draft page follows `blocked` like `deploying`.                                                                                                                                                                                                                                                                                                                                                                                                                                              |

What stays as it was:

- Host authorization stays authoritative. The guard runs after FieldOps authorizes the actor,
  inside the completion transaction, and can only deny.
- `jobs.recordInspection` keeps the app's writer rule and row lock.
- A plan never names its recipe: the recipe is chosen by which members the plan has.

## Digests and generations (from the managed e2e)

These come from the standalone run of the suite. Plan, rule, page, storage, source and suite
digests are stable. Artifact and evidence digests change with every build, because the
descriptor names the build run. In the full `e2e:managed` run, the approved C5 artifact was
`sha256:142379ab…eebf` and the approved C2 artifact was `sha256:c90f1c50…7b76`.

| What                     | Digest                                                                                                                                 |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| C5 plan / rules / source | `sha256:7a65a6f5…ecaf9d` / `sha256:60dc8a1d…c069` / `sha256:87a3a5e3…ffb8c5` (with the author's acceptance cases)                      |
| C2 plan / rules / source | `sha256:d9d94e45…a4a7139` / `sha256:b3fac331…7a262e` / `sha256:131a1098…4cc094`                                                        |
| Pages (C5 and C2 alike)  | job-inspection `sha256:bb55bc43…40118d`, outstanding-inspections `sha256:492ea19f…49c4ba2`, record-inspection `sha256:d1984709…971834` |
| Storage                  | `sha256:e35399a7…93d9b9`                                                                                                               |
| Suites                   | $2,500 revision 1 `sha256:42ee4a94…78f95e0`; $5,000 revision 2 `sha256:487632e8…fa0647`; $2,500 again revision 3                       |
| C5 builds                | no suite `sha256:84873688…f288ac`; $2,500 suite (failed) `sha256:b93cc91e…5761f`; approved `sha256:7ef92947…25f4163`                   |
| C2 approved              | `sha256:434ef376…fc246fd3`                                                                                                             |
| Generations              | g0 1; C5 2; C2 3; restore of C5 4                                                                                                      |

The local `eachform-build-worker build` of the same C5 bundle with the $5,000 suite produced
artifact `sha256:cddc10f3…5721aa` with manifest `sha256:32a0845d…7931`. The manifest pins the
three pages, `storage.json`, `hooks/job-before-complete.wasm` (`sha256:1c71f882…b8099`) and
`requires.actions = {jobs.recordInspection}`. The worker reported:
`evidence job.beforeComplete revision 2 sha256:487632e8…: 20 of 20 passed`, reproducible: yes.

The page manifests of the committed page plans are unchanged from `HEAD`:
customer-issue-tracking `2ebe052c…8c96`, equipment-management `8dd76664…bffe`, 1.1.0
`9c898cdd…bcca12`, 2.0.0 `df0cc6f9…317771`, scheduled-jobs `1cdba968…104e`.

## Demo (FieldOps, managed)

1. Build the plan:

   ```sh
   eachform plan build apps/reference-field-service/eachform/plans/compliance/installation-compliance.plan.json \
     --catalog …/fieldservice.catalog.json --contract …/fieldservice.contract.json \
     --acceptance …/plans/guards/installation-compliance.acceptance.json --out c5
   ```

   Then `eachform feature push c5 --app fieldservice` and `eachform build start … --wait`. The
   build succeeds, and so do the draft preview and the Studio offer, without any provider
   evidence.

2. `eachform release approve <build> --digest <artifact>` is refused with `evidence_missing`.
3. `eachform suite push suites/installation-compliance-5000.suite.json --app fieldservice
   --feature installation-compliance`, then `build start` again. The same source is rebuilt;
   `eachform evidence show <build>` shows `passed (20 of 20)`.
4. `eachform studio offer <build> … --fixtures previews/installation-compliance.preview.json`. A
   tenant admin previews and requests the revision in Studio, and the request shows
   `evidence: passed`.
5. The operator stages the next generation (`guard-rollout stage --generation g --guard
   installation-compliance=<artifact>`). Then `eachform publication approve <id> --digest …
   --binding … --evidence <evidence digest>`.
6. After each operator step (`attest`, `activate`), run `eachform guard-rollout report --tenant
   tenant-a --hook job.beforeComplete --state <state> --generation <g> --guard
   installation-compliance=<artifact>`. Studio shows `deploying` while the guard is staging,
   `blocked` while activation is refused, and `active` once it is open.
7. Supervisors use "Outstanding inspections" → "Record the checklist". The job's checklist becomes
   complete in the app's own records, and completion follows the $5,000 rule.

## Refusals, verbatim (managed e2e)

- Missing: `refused: No provider suite covers job.beforeComplete of installation-compliance. Approving a guard needs passing provider tests: push the suite (`eachform suite push <suite.json> --app <app> --feature installation-compliance`), rebuild, and approve the new build. (evidence_missing)`
- Failed, through `release approve` and `publication approve` alike: `refused: The provider suite for job.beforeComplete (revision 1) failed on artifact sha256:b93cc91e84b0fb193a1e1ed88ebf7e4e081c339db47f623f7a7e6b2cdfc5761f: 17 of 20 cases passed. Failed: commercial 250001: evidence, no approval; commercial 250001: evidence, approval refused; another tenant, commercial 250001: evidence, no approval. Fix the feature, rebuild, and approve the new build. (evidence_failed)`
- Wrong artifact: `refused: Evidence sha256:8ce18b8a2dbf2ab4dacb5fbe1011850568abae523758a907b66801b45dff210a was recorded for artifact sha256:b93cc91e84b0fb193a1e1ed88ebf7e4e081c339db47f623f7a7e6b2cdfc5761f (installation-compliance 3.0.0), not for sha256:7ef92947d11d74b57ad177c59be919f955afdb46954e9e1861df27b2925f4163 (installation-compliance 3.0.0). Approve with the evidence of the artifact you approve: `eachform evidence show <build>` lists it. (evidence_wrong_artifact)`
- Stale: `refused: Evidence sha256:8ce18b8a…210a for job.beforeComplete ran suite revision 1 (sha256:42ee4a94…5e0); the current suite is revision 2 (sha256:487632e8…0647). Rebuild the feature to run the current suite, then approve the new build. (evidence_stale)`
- Studio, while the request for the failing build waits: the view has `evidence.state` `failed`
  and next step "Your provider runs its own tests on this revision before approving it; they
  have not passed yet."
- Studio, blocked: `The app's job.beforeComplete guard rollout is blocked: activation of generation 2 refused: b has not attested readiness`,
  with next step "Your provider's app has not switched this revision's guard on. Ask your FieldOps
  provider to finish the guard rollout."
- Completion above $5,000 without approval: `supervisor approval required for commercial jobs over $5,000`.
  Under C2 at $3,000: `supervisor approval required for commercial jobs over $2,500`.

## Coverage

- CLI:
  - `mixed-plans.test.ts`: mixed plans check and build into one bundle, and the guard-only and
    page-only bytes are unchanged;
  - `evidence-commands.test.ts`, 8 tests;
  - updated guard-plan and action-view tests.
- Build worker:
  - `template.rs` `pinned_pages_pass_through`;
  - `evidence.rs`, 3 unit tests;
  - the lease test `a_lease_carries_its_provider_suites_into_the_job`;
  - Docker `tests/evidence.rs`, 2 tests: both suites on the artifact (20 of 20, and exactly 3
    failures), a tampered suite, another hook, no `evidence` key without suites, and a mixed
    template that builds reproducibly and refuses a tampered page.
- Management:
  - `tests/guard_evidence.rs`, 5 tests: suites, the gate (missing, unrun, failed, stale, wrong
    artifact, unknown, approved, grandfathered), rebuild on a new suite, a skipped case, and
    Studio plus publication approval;
  - `studio_publications.rs`: rollout-aware status (deploying, blocked, other artifact, older
    generation, active; engineers 403);
  - existing approval tests push the suite.
- Server SDK: the relay passes `blocked`, `evidence` and `guards` through.
- Refapp:
  - the catalog test (`jobs.recordInspection` authorable; no diagnostics left);
  - the Studio draft page follows `blocked`;
  - `examples/features/installation-compliance/hooks/provider-suites.test.ts` checks both suites
    against the hand-written reference guard.
- Managed e2e:
  - `tests/e2e/src/installation-compliance.e2e.ts`, 4 scenarios, on slice 4's two-runtime stack
    with the Studio relay and its own control database
    (`eachform_control_e2e_installation_compliance`);
  - Phase 3, slice 4 and slice 5 now push the provider suite before their guard builds.

## Commands and results

Strictly one after another, from the repo root, infra up. Baseline on `5fe9128`: check (TS
3914, Rust 383, protocol features 70), onboarding smoke, refapp 137, management 164, e2e 77,
e2e:managed 67.

| Command                                                                                                     | Exit      | Result                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mise x -- cargo clippy -p eachform-protocol -p eachform-build-worker -p management --all-targets`          | 0         | clean                                                                                                                                                                                                                                                                                                                    |
| `cargo test -p eachform-build-worker --lib`; `--test evidence` (Docker)                                     | 0         | 29 passed; 2 passed                                                                                                                                                                                                                                                                                                      |
| `mise run management:test -- -E 'binary(guard_evidence)'`                                                   | 1, then 0 | first a test-side type error, then 1 failure: a repeated build request picked the older succeeded run (no ordering). Fixed by ordering by `created_at`, `id` descending; 5/5                                                                                                                                             |
| `mise run management:test -- -E 'binary(studio_publications) \| binary(guard_evidence)'`                    | 0         | 9/9 (after making the pending reasons specific)                                                                                                                                                                                                                                                                          |
| `pnpm --filter @eachform/cli exec vitest run src`                                                           | 0         | 26 files, 254 tests                                                                                                                                                                                                                                                                                                      |
| `pnpm -C tests/e2e exec tsc --noEmit -p .`; `pnpm exec oxlint tests/e2e/src packages/cli/src`               | 0         | clean (after 3 `valid-expect` fixes)                                                                                                                                                                                                                                                                                     |
| `eachform-build-worker build --src c5 … --suite installation-compliance-5000.suite.json --suite-revision 2` | 0         | the mixed artifact, 30 acceptance cases and 20 of 20 suite cases passed, reproducible                                                                                                                                                                                                                                    |
| `mise run management:test`                                                                                  | 0         | 170/170 (164 + 6), run twice (before and after the reason wording)                                                                                                                                                                                                                                                       |
| `mise run refapp:test`                                                                                      | 1, then 0 | the catalog test still expected `jobs.recordInspection` not to be authorable; updated: 137/137                                                                                                                                                                                                                           |
| `mise run e2e`                                                                                              | 1, then 0 | the local config picked up the new managed suite; excluded it: 77/77                                                                                                                                                                                                                                                     |
| `mise run e2e:managed -- src/installation-compliance.e2e.ts`                                                | 0         | 4/4, first run, 85 s                                                                                                                                                                                                                                                                                                     |
| `mise run e2e:managed`                                                                                      | 0         | 71/71 (67 + 4), first run, no retry needed, 753 s                                                                                                                                                                                                                                                                        |
| `mise run onboarding:smoke`                                                                                 | 0         | passed                                                                                                                                                                                                                                                                                                                   |
| `mise run --continue-on-error check`                                                                        | 1         | `ts:fmt` fails only on the two untracked plan documents, which were left untouched. Everything else passed: TS tests 3938 passed (3914 + 24), 109 skipped; Rust 390 passed (383 + 7), 12 skipped; protocol features 70; lint, typecheck, deny, fmt, repo lint, contract and protocol drift checks clean; no timing flake |

## One-time changes

- A new control-plane migration (forward-only, append-only triggers): `guard_suites`,
  `guard_evidence`, `guard_rollouts`.
- **Approving any guard-bearing artifact now needs provider evidence.** Existing deployments must
  `suite push` and rebuild before the next guard approval. Artifacts approved before this change
  are grandfathered.
- Protocol additions are optional fields. The build-lease size limit is raised to 2944 KiB
  (`documents.json`, Rust).
- The FieldOps catalog digest changes (`jobs.recordInspection` is authorable) and every committed
  plan is re-pinned. Their page manifests are unchanged.
- Publication views can carry the new state `blocked`. For guard-bearing revisions, `active`
  now also needs a rollout report.
- A build request for an already-built draft rebuilds it when its artifact did not run the
  current suites.
- CLI approval refusals end with ` (<code>)`, and server messages are kept up to 1200 characters.
- `mise.toml`: only the `e2e:managed` description and its control-database comment changed. The
  e2e configs register the new suite: managed include, local exclude.

## Remaining gaps

- **Evidence trust equals worker trust.** The worker that runs the author's cases also runs the
  provider's. There is no separate attestation of the evidence.
- **The rollout report is an authenticated operator call.** The app does not sign it, so Studio's
  `active` is as accurate as the reporting. The reference app's operator CLI does not report on
  its own yet; the e2e reports after each step.
- **No re-run of evidence on an existing artifact.** A new suite revision needs a rebuild. The
  rebuild is automatic on `build start`, but it produces a new artifact digest to review.
- **The Console shows no evidence.** It shows the gate's refusal; the CLI's `evidence show` and
  the publication list carry the evidence.
- **One hook per suite, at most four suites per lease.** Suites have guard cases only and no UI
  cases.
- The frozen M5 validation suite, more hooks and external tenant authoring are out of scope.
