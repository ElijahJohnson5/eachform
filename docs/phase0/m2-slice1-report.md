# M2 first slice and M0/M1 follow-ups

Branch `wp/m2-sdk-onboarding` from `main` at `db4ea07` (M0/M1 reviewed at merge `7c5f23c`). Same
pinned WSL2 environment as `m0-m1-implementation-report.md`. M2 catalog and Studio authoring are
not started.

## Commits

| Commit    | Slice                                                                                   |
| --------- | --------------------------------------------------------------------------------------- |
| `7694400` | Runtime: an expired lease stays expired after a backward clock step                     |
| `a6ab356` | Studio: tenant switching in one host session, and the stale-tab fix it exposed          |
| `ac8d225` | SDK packaging: packed tarballs install outside the workspace                            |
| `a8416ca` | Onboarding: independent-host smoke test and trial report (`m2-sdk-onboarding-trial.md`) |

## Runtime lease expiry after a backward clock step

`Runtime::serving` compared the wall clock with the active generation's `notAfter` on every
request, so the WSL2 clock step recorded in the M0/M1 report revived an expired generation and a
guard answered `allowed`. Expiry is now latched on the generation (`api::Active`) the first time it
is seen at or past `notAfter`; only a newly verified generation serves. Signed expiry, generation
anti-rollback and the fail-closed answers are unchanged.

Regression: `crates/runtime/tests/managed_lifecycle.rs`
`an_expired_generation_stays_expired_when_the_clock_steps_back` (ManualClock: expire, step back
2 s, stay expired through guards, slots, health, ack and a re-sync, then activate generation 2).
With the latch disabled it fails at the first guard after the step.

Not changed: the request freshness check (`timestamp before the runtime started`) still uses the
system clock, and the latch is in memory, so a restart combined with a backward step restores an
expired cached snapshot by the clock at restart.

## Tenant switch in one host session

FieldOps had no tenant switch. It now has one: `switchSessionTenant` moves a live session to another
tenant after a membership check, behind a server action. The new `studio.e2e.ts` case switches
Acme → Birch → Acme → Cedar (supervisor) → Birch with Studio disabled → Acme in one browser
session.

It found a bug: a Studio tab left open under Acme saved into Birch after the session switched in
another tab. Studio pages now carry the instance id they were rendered for
(`studioInstanceFor`, header `x-eachform-studio-instance`); the relay answers 409
`studio_context_changed` before any exchange, lookup or write. The header is optional and only
refuses; a page that omits it keeps the per-request re-resolution but not the stale-tab check.

## SDK onboarding

See `m2-sdk-onboarding-trial.md`: steps, timings, 93 lines of host glue, friction F1–F18 and the
SDK-local resolution experiment. Recommendation: keep the sidecar for Level 1 and close its setup
gap first (a published runtime binary or image, one CLI command to assemble, pin and start a dev
config). Revisit SDK-local resolution only with shared Rust/TS loader conformance fixtures.

## Gate results on `a8416ca`

| Command                                                    | Exit | Result                                                                                                                            |
| ---------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------- |
| `mise run --continue-on-error check`                       | 1    | Only `ts:fmt`, on the two untracked plan documents. rust:test 359/359, ts:test 2882 passed / 109 skipped, protocol features 67/67 |
| `pnpm exec oxfmt --check .` without the two plan documents | 0    | 1439 files                                                                                                                        |
| `mise run onboarding:smoke`                                | 0    | 7/7 checks, prepared run 9.0 s                                                                                                    |
| `mise run management:test`                                 | 0    | 147/147                                                                                                                           |
| `mise run refapp:test`                                     | 0    | 110/110                                                                                                                           |
| `mise run e2e`                                             | 0    | 43/43                                                                                                                             |
| `mise run e2e:managed`, attempt 1                          | 1    | Studio 7/7; Phase 3 did not start: management could not bind its free port 44835 (`Address already in use`)                       |
| `mise run e2e:managed`, attempt 2                          | 0    | 15/15 (Phase 3 8, Studio 7), lease expiry scenario included                                                                       |

Targeted runs during the slice: `managed_lifecycle` 9/9; `eachform-runtime` 239/239 (one earlier
run failed `runtime_connections a_full_server_makes_room_by_closing_an_unauthenticated_connection`
while two agents were compiling in parallel, then passed); `studio.e2e.ts` failed 6/7 before the
stale-tab fix and passed 7/7 after; `studio.test.ts` 8/8; `onboarding:smoke` cold 10.1 s and
prepared 5.2 s in the onboarding agent's runs.

## Remaining

- The free-port pick in `tests/e2e/src/managed/stack.ts` can race with another socket; one retry
  passed.
- The request freshness check and a restart during a backward clock step (above).
- The onboarding deferrals in `m2-sdk-onboarding-trial.md`, the unclaimed `@eachform` npm scope
  first.
