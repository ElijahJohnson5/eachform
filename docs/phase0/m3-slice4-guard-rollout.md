# M3 slice 4: coordinated activation, emergency suspension and rollback of a mandatory guard

Branch `wp/m3-guard-rollout`, on `3122032` (`main`, after M3 slice 3). Not committed by the
implementing agent (the lead commits). Decision record:
[ADR-0021](../adr/0021-coordinated-guard-activation.md). Date: 2026-12-04. Toolchain: as pinned
in `mise.toml`, `rust-toolchain.toml` and `Cargo.toml`.

## The design as built

The Installation Compliance completion guard (`job.beforeComplete`) is **mandatory** for an
organization once FieldOps has an enforcement row for it: no completion commits unless a runtime
instance the operator proved ready evaluated the activated rules for that very request. Two
runtime instances (`a`, `b`) serve one environment; management is never on the completion path.

| Layer             | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rule (approved)   | Commercial jobs: always 3 verified photos and a complete checklist; supervisor approval only above 500,000 cents. Guard source, acceptance cases, shared guard fixtures (nine new boundary envelopes at 499,999 / 500,000 / 500,001), the Rust and TS reference rules and the e2e expectations changed together.                                                                                                                                                                                                        |
| Protocol          | `crates/protocol/src/attestation.rs`: attestation key (HKDF-SHA256, salt `eachform/v1`, info `eachform/v1/attestation`), `seal`/`open` of `v1.<b64url canonical JSON>.<hex HMAC-SHA256>` (constant-time, canonical re-check, 4 KiB cap), `guard_set_digest`. Shared vectors `protocol/fixtures/attestation/vectors.json`, checked by Rust and TS.                                                                                                                                                                       |
| Runtime           | Identity (`instance` from the cache directory, `boot` per process). Every evaluated `POST /v1/evaluate-guard` answer carries an evaluation receipt in `x-eachform-guard-attestation`. New signed `POST /v1/guard-readiness {tenant, hook, challenge}`: generation, guard set and members, lease end, kill switch deny, the challenge; `503 snapshot_expired`/`state_unknown` unless active. Guard set computed after kill-switch disables.                                                                              |
| Server SDK        | `guardFleet` / `guardFleetFromEnv()` (`EACHFORM_GUARD_FLEET="a=url,b=url"`), `evaluateGuard(…, { member })` (no installation-index bypass; `receipt` on allowed decisions), `attestGuardReadiness`, `openGuardAttestation`, pure `checkReadiness`/`checkReceipt`, `GuardFenceError` (503, kind `enforcement_fenced`, host's own text). Fake runtime: readiness route and receipts.                                                                                                                                      |
| FieldOps: data    | Migration `0008_guard_enforcement.sql`: `guard_enforcement` (per organization and hook: `open/staging/blocked/suspended`, active guard set and generation floor, staged candidate, explicit fleet ≤ 16, message), `guard_readiness` (latest token per member), `guard_completion_receipts` (one per fleet-authorized completion, keyed by receipt digest), `guard_enforcement_events` (audit).                                                                                                                          |
| FieldOps: barrier | `guard-enforcement.ts` `enforceCompletion`, inside the completion transaction: unlocked read → not `open` refuses; evaluate on the job's member (sha256(job id) mod fleet, no failover); lock the row `FOR SHARE`, recheck state, floor and guard set; `checkCompletionReceipt` (MAC, app, env, tenant, hook, request digest, trace, `allowed`, guard set, generation ≥ floor, attested instance and boot, age ≤ 30 s, lease); insert the receipt (conflict = replay → refuse). REST, server action and batch share it. |
| FieldOps: rollout | `guard-rollout.ts` + `pnpm guard-rollout` (`src/scripts/guard-rollout.ts`): `stage`, `attest [--member]`, `activate [--max-age-s 120] [--min-lease-s 60]` (refusal → `blocked` with reasons), `suspend --reason` (database only), `status`, `check-receipt`. Each locks the row `FOR UPDATE` and writes an event. User texts in `fence-detail.ts`.                                                                                                                                                                      |
| E2E               | `tests/e2e/src/guard-rollout.e2e.ts` on its own control database `eachform_control_e2e_guard_rollout`: management, build worker, two managed runtimes (b behind a proxy with a new `hold` mode), the built app with the fleet, its CLI and batch, Chromium. `managed/service.ts` split out of `managed/stack.ts` (behavior-preserving).                                                                                                                                                                                 |

### Refusals users see (`FENCE_DETAIL`)

| Reason      | Text                                                                                                                             |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------- |
| staging     | This organization's completion rules are being updated, so jobs can't be completed right now. Try again in a few minutes.        |
| blocked     | An update to this organization's completion rules did not finish, so jobs can't be completed until an administrator resolves it. |
| suspended   | Job completion is suspended for this organization by an administrator.                                                           |
| changed     | The completion rules changed while this job was being completed, so it was not completed. Try again.                             |
| unconfirmed | The completion rules for this job couldn't be confirmed, so it was not completed. Try again later.                               |

Operators get the diagnostic (`<reason>: <member>: …`) in the log line
`fieldservice.completion.fenced` and the trace id; users get the text and the trace id.

## Generations and artifacts (managed e2e run)

From the passing run of `mise run e2e:managed -- src/guard-rollout.e2e.ts` (fresh control database,
so the environment starts at generation 1):

| Step                         | Generation | Guard set member (artifact descriptor digest)                                   |
| ---------------------------- | ---------- | ------------------------------------------------------------------------------- |
| R1 (1.1.0) staged, activated | 2          | `sha256:b9fbfdb8b0bef5f1a5b09724e04c73673a07558009b0e47b93abf23306ee82c9`       |
| R2 (1.2.0) staged, activated | 3          | `sha256:c8b171b2b94fa2792db3d1a6b6258705fd5bbb0bb2f9757f3156f486934f8d49`       |
| Rollback to R1               | 4          | `sha256:b9fbfdb8b0bef5f1a5b09724e04c73673a07558009b0e47b93abf23306ee82c9` again |

Artifact digests depend on the build (they change with any source change); generations are
those of this run.

Refusals, verbatim from that run:

```text
staging:            This organization's completion rules are being updated, so jobs can't be completed right now. Try again in a few minutes.
blocked rollout:    activation of generation 2 refused: a has not attested readiness; b has not attested readiness
                    state: blocked
blocked:            An update to this organization's completion rules did not finish, so jobs can't be completed until an administrator resolves it.
restarted runtime:  The completion rules for this job couldn't be confirmed, so it was not completed. Try again later.
stale runtime:      a: instance rt-b0a6684694f7ff9d038a1c940e67e1c6 boot 1340f396b2b31b10f1d86bec7baa72e6 generation 3 lease 1796498506: ready
                    b: refused: generation 2 is older than the required 3
                    state: staging
expired readiness:  activation of generation 3 refused: a attestation is 3 s old (max 1 s); b attestation is 3 s old (max 1 s)
                    state: blocked
lease:              activation of generation 3 refused: a the lease ends in 86373 s (min 200000 s); b the lease ends in 86373 s (min 200000 s)
                    state: blocked
suspended:          Job completion is suspended for this organization by an administrator.
kill switch:        a: refused: the kill switch denies the hook on this member
                    b: refused: the kill switch denies the hook on this member
                    state: suspended
stale receipt:      refused: generation 2 is older than the required 4
replayed receipt:   refused: the receipt already authorized a completion
```

## Demo

```sh
mise run infra:up && mise run e2e:managed -- src/guard-rollout.e2e.ts   # the whole flow, scripted
```

By hand on a managed stack with two runtimes and the app started with
`EACHFORM_GUARD_FLEET="a=http://…,b=http://…"` (one runtime key for both):

1. Engineer and publisher build and approve Installation Compliance 1.1.0 (R1).
2. `pnpm guard-rollout stage --tenant tenant-a --generation <n> --guard installation-compliance=<R1 artifact>`:
   completions of tenant A are refused with the "being updated" text.
3. `pnpm guard-rollout attest --tenant tenant-a` before the install: both members refused
   (`generation n-1 is older than the required n`); `activate` is refused and the organization
   is visibly `blocked`.
4. `eachform install tenant-a installation-compliance --artifact <R1> …`; wait until both
   runtimes serve `n`; `attest` (both ready), `activate`. REST, the job page and
   `pnpm complete-jobs` complete jobs with evidence and record receipts; a job without photos is
   denied with R1's message.
5. Restart runtime b: its jobs are refused ("couldn't be confirmed") until `attest --member b`.
6. Stage R2, hold runtime b on the old generation: `attest` and `activate` refuse; release b,
   re-attest; `activate --max-age-s 1` after a pause and `--min-lease-s 200000` refuse; then
   activate R2.
7. Stop management, write a kill-switch deny on both runtimes, `suspend --reason …`: REST, UI and
   batch refuse tenant A; tenant B completes; tenant A's approval still works.
8. Start management, stage R1's guard set at a higher generation, `eachform rollback …`, lift the
   deny, `attest`, `activate`: R1's rules are back.
9. `check-receipt` with an old receipt (older generation) and the last one (replay): both refused.

## One-time changes

- Host (FieldOps): migration `0008`; the `guard-rollout` script; `EACHFORM_GUARD_FLEET` in the
  app's environment when an organization gets an enforcement row; the completion guard now goes
  through `enforceCompletion`.
- Runtime: persisted instance id now part of attestations (no new configuration); new route
  `/v1/guard-readiness`.
- Root config: the `e2e:managed` task description and comment in `mise.toml` list slice 4 and
  `eachform_control_e2e_guard_rollout` (made by the lead in `bbd4a6c`).

## Commits (proposed groups, compiling order)

Each group depends only on the ones above it (by imports and fixtures). Not verified by building
each group on its own: the agent may not commit or stash; the whole tree was built and tested.

| #   | Proposed commit                                                                        | Files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `fix(guard): installation compliance needs evidence for every commercial job`          | `examples/features/installation-compliance/**`, `protocol/fixtures/expectations.json`, `protocol/fixtures/guards/installation-compliance.json`, `protocol/fixtures/valid/guard-envelope/jbc-commercial-*` (9 new), `crates/protocol/tests/conformance.rs`, `packages/protocol/src/conformance.test.ts`, `crates/build-worker/tests/pipeline.rs`, `crates/runtime/{benches/guard_eval.rs,tests/extism_comparison.rs,tests/sandbox_matrix.rs}`, `tests/e2e/src/{completion.e2e.ts,harness.ts,phase3.e2e.ts}` |
| 2   | `feat(runtime): guard attestations, readiness and evaluation receipts`                 | `crates/protocol/src/{attestation.rs,signing.rs,lib.rs}`, `protocol/fixtures/attestation/vectors.json`, `crates/runtime/src/api/{attest.rs,auth.rs,mod.rs,handlers/guards.rs,handlers/mod.rs}`, `crates/runtime/src/installations/{guard_set.rs,mod.rs,load.rs}`, `crates/runtime/src/managed/{mod.rs,accept/build.rs}`, `crates/runtime/tests/guard_attestation.rs`, `protocol/README.md`                                                                                                                 |
| 3   | `feat(server-sdk): guard fleet, readiness and receipt checks`                          | `packages/server-sdk/src/{attestation.ts,attestation.test.ts,guard-fleet.ts,guard-fleet.test.ts,guard-enforcement.ts,fake-runtime-attest.ts,fake-runtime.ts,fake-runtime-api.ts,guard.ts,errors.ts,runtime-client.ts,server-options.ts,server-setup.ts,server-state.ts,server.ts,index.ts}`, `packages/server-sdk/README.md`                                                                                                                                                                               |
| 4   | `refactor(e2e): managed Service helpers out of managed/stack.ts` (behavior-preserving) | `tests/e2e/src/managed/service.ts`, `tests/e2e/src/managed/stack.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 5   | `feat(refapp): host-local guard enforcement and rollout`                               | `apps/reference-field-service/migrations/0008_guard_enforcement.sql`, `src/server/db/schema.ts`, `src/server/eachform/{fence-detail.ts,guard-enforcement.ts,guard-rollout.ts,guard-rollout-cli.ts,completion-guard.ts,guard-enforcement.db.test.ts,guard-rollout.db.test.ts}`, `src/server/eachform.ts`, `src/scripts/guard-rollout.ts`, `src/test/eachform-env.ts`, `package.json`, `README.md`                                                                                                           |
| 6   | `test(e2e): guard rollout across two managed runtimes`                                 | `tests/e2e/src/managed/proxy.ts`, `tests/e2e/src/guard-rollout.e2e.ts`, `tests/e2e/src/guard-rollout/{stack.ts,steps.ts}`, `tests/e2e/vitest.managed.config.ts`, `tests/e2e/vitest.config.ts` (exclude), `tests/e2e/README.md`                                                                                                                                                                                                                                                                             |
| 7   | `docs: coordinated guard activation (ADR-0021, M3 slice 4)`                            | `docs/adr/0021-coordinated-guard-activation.md`, `docs/adr/README.md`, `docs/phase0/m3-slice4-guard-rollout.md`                                                                                                                                                                                                                                                                                                                                                                                            |

## Verification (exact commands, exit status)

Run strictly one after another (infra up). Logs under the agent's scratchpad.

| Command                                                  | Exit | Result                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mise run e2e:managed -- src/guard-rollout.e2e.ts` (1st) | 1    | 1 passed, 5 failed: the test read `code`/`detail` from the REST body, which FieldOps renders as `{error, message, reasons, traceId}`; scenario a then stopped before installing R1, so b (runtime never reached generation 2), e (`HTTP 409. There is no previous artifact to roll back to.`) and f followed. Fixed the test's field names |
| `mise run e2e:managed -- src/guard-rollout.e2e.ts` (2nd) | 0    | 6 passed (87 s)                                                                                                                                                                                                                                                                                                                            |
| `mise run management:test`                               | 0    | 154 tests run: 154 passed                                                                                                                                                                                                                                                                                                                  |
| `mise run refapp:test`                                   | 0    | 19 files, 133 tests passed                                                                                                                                                                                                                                                                                                                 |
| `mise run e2e` (1st)                                     | 1    | 77 passed, 1 failed suite: the plain config also picked up `guard-rollout.e2e.ts` (`E2E_CONTROL_ADMIN_URL and DATABASE_URL are not set: run mise run e2e:managed`). Fixed: excluded in `vitest.config.ts` like the other managed suites                                                                                                    |
| `mise run e2e:managed` (1st, full)                       | 0    | 6 files, 42 tests passed (36 before plus 6)                                                                                                                                                                                                                                                                                                |
| `mise run onboarding:smoke`                              | 0    | prepared mode, 7 smoke checks, 8 negative checks                                                                                                                                                                                                                                                                                           |
| `mise run --continue-on-error check` (1st)               | 1    | `ts:fmt`: the two untracked plan docs and this file (re-formatted); `ts:lint`: `unicorn(consistent-function-scoping)` on a helper in `packages/protocol/src/conformance.test.ts` (hoisted). `ts:test` 3328 passed, `rust:test` 383 passed                                                                                                  |
| `mise run e2e` (2nd)                                     | 0    | 10 files, 77 tests passed                                                                                                                                                                                                                                                                                                                  |
| `mise run --continue-on-error check` (final)             | 1    | only `ts:fmt`, on `docs/eachform-self-service-implementation-plan.md` and `docs/plans/Final-implementation-plan-review.md` (untracked, not formatted by this slice); `ts:test` 3328 passed, 109 skipped; `rust:test` 383 passed; `rust:test-protocol-features` 70 passed; all else passed                                                  |

Targeted runs during development: runtime `guard_attestation`, `managed_lifecycle`, `kill_switch`,
`runtime_api`, `response_mac` and the protocol library together (125 passed, clippy clean); SDK
`attestation`, `guard-fleet` and fake runtime tests; `packages/protocol` conformance (1048 passed).

## Remaining M3 exit gaps

- **The guard cannot be emitted from a plan.** `eachform plan build` (`packages/cli/src/plan/lower.ts`)
  always emits `logic: {}`; there is no guard/hook lowering. Installation Compliance stays
  hand-written TypeScript compiled through the verified Wasm build. M3's "plan → guard" path is
  open.
- **Console/Studio surface.** Rollout is an operator CLI in the host; no Console or Studio page
  shows enforcement state, readiness or the audit events.
- **Fleet membership** is static host configuration; adding or removing an instance means a new
  stage and activation. No discovery, no failover (by design for the reference slice).
- **Tentative defaults**: receipt age 30 s, readiness age 120 s, minimum lease 60 s, per-job
  routing (sha256 mod fleet size).
- **Restart re-attestation is manual** (`attest --member`); a supervisor/hook that re-attests on
  boot is not built.
- **One hook.** Only `job.beforeComplete` for FieldOps is enforced through the fleet; other hooks
  keep the plain guard call.
