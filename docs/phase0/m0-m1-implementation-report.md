# Eachform M0 and M1 implementation report

Baseline commit `f89dd55280af31e173226c503ecd868ef3bbcb9a`, branch `wp/m0-m1-studio`. The results
below are for the working tree that is committed as that branch. This report covers the pinned
Linux gate (M0), delegated tenant identity (M1a), tenant-owned fixture drafts (M1b), the in-host
Studio entry and the Adaptive→Eachform rename. M2 has not started.

## Commits

The verified tree is split into one commit per slice, applied in this order on `wp/m0-m1-studio`:

| Commit    | Slice                                                                |
| --------- | -------------------------------------------------------------------- |
| `a69fd84` | Eachform rename, compatibility aliases dropped                       |
| `0f400d5` | M1a: environment-bound Studio broker and delegated sessions          |
| `a879b8a` | M1b: tenant-owned fixture drafts in the registry                     |
| `8654db8` | Host Studio: relay, FieldOps entry and the managed-stack Studio gate |

This report is committed last. The tree after `8654db8` is the verified tree. Each intermediate
commit was checked on its own in a detached worktree: `a69fd84` with
`cargo check --workspace --all-targets --locked` and `pnpm exec tsc -b`, and `0f400d5` and `a879b8a`
with `cargo check -p management --all-targets --locked` and the Console `types:check`. All passed.

## Acceptance status

| Slice                        | Verified by                                                                                                                                                                                                                                                                   |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M0 baseline                  | The pinned Linux gate below, run on disposable databases. Two-tenant behavior through the direct completion API (`e2e`, `completion.e2e.ts`). Managed build, approval, install, atomic activation and rollback against the real stack (`e2e:managed`, `phase3.e2e.ts`)        |
| M1a delegated identity       | `apps/management/tests/api_studio.rs` (4 tests) and `tests/e2e/src/studio.e2e.ts` (6 tests) against the real control plane and the built FieldOps app. Broker issue, opt-in and revocation go through the provider Console in Chromium                                        |
| M1b scoped fixture ownership | `apps/management/tests/studio_drafts.rs` (2 tests) and `studio.e2e.ts`. Two tenants, known-ID refusal that is indistinguishable from an unknown ID, provider/worker/runtime paths refusing tenant-owned rows and bytes. The provider lifecycle is unchanged (`phase3.e2e.ts`) |
| Host Studio                  | `studio.e2e.ts`: a mapped admin opens `/studio` without another login, and the browser never contacts management. `packages/server-sdk/src/studio.test.ts` covers the relay in isolation                                                                                      |
| Eachform rename              | The full gate after the rename (pass 3), the CLI and SDK export checks, and the residual-name audit below                                                                                                                                                                     |

## Environment

| Item           | Version                                                                                                                                                                 |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host           | WSL2 Ubuntu, kernel 6.18.58.1-microsoft-standard-WSL2, 16 cores, 31 GB                                                                                                  |
| mise           | 2026.12.1 linux-x64                                                                                                                                                     |
| Docker         | Engine 29.8.0 (Docker Desktop 4.92.0), Compose v5.5.1                                                                                                                   |
| Rust           | rustc and cargo 1.100.1 (`rust-toolchain.toml`)                                                                                                                         |
| Node, pnpm     | 26.14.0, 12.25.1                                                                                                                                                        |
| Pinned tools   | cargo-nextest 0.9.152, cargo-deny 0.22.2, taplo 0.10.0, typos 1.53.0, actionlint 1.7.12, extism js-pdk 1.7.0, binaryen 133, wasm-tools 1.263.0                          |
| Infrastructure | Compose project `eachform`: `postgres:18.7-alpine` (TLS 1.3 only) and `chrislusf/seaweedfs:4.56`. Data was wiped and recreated with the renamed databases before pass 3 |

Every version matches `mise.toml` and `rust-toolchain.toml`.

## Test databases

Every suite ran against disposable databases. No test touched the development databases
(`eachform_control`, `fieldservice`).

| Suite                               | Database                                                                                                                                        |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `management:test`                   | One `eachform_control_test_N` copy per test, created by the `eachform_control_test` role (CREATEDB, not a superuser)                            |
| `refapp:test`, `e2e`, `e2e:managed` | `fieldservice_test`, reset by every run. The setup refuses a name that does not end in `_test`. These suites share it and ran one after another |
| `e2e:managed`                       | `eachform_control_e2e` (Phase 3) and `eachform_control_e2e_studio` (Studio), recreated per run by the `eachform_control_test` role              |

## Gate results, pass 3 (after the rename, authoritative)

Logs were kept outside the repository. Commands ran in this order, one at a time.

| Command                                                                                                                            | Exit      | Key output                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm install --frozen-lockfile`                                                                                                   | 0         | Lockfile up to date, supply-chain policies pass                                                                                                                                                                                                                                                                                                                                |
| `mise run --continue-on-error check`                                                                                               | 1         | One task failed: `ts:fmt`, only on the two untracked plan documents (below). rust:test 358 passed, 12 skipped; rust:test-protocol-features 67 passed; ts:test 2874 passed, 109 skipped. rust:lint (`-D warnings`), rust:fmt, rust:deny, ts:lint, ts:typecheck, ts:management, ts:refapp (`next build`), protocol:check, refapp:contract-check, repo:lint and guests:build pass |
| `pnpm exec oxfmt --check . '!docs/eachform-self-service-implementation-plan.md' '!docs/plans/Final-implementation-plan-review.md'` | 0         | 1423 files, all formatted                                                                                                                                                                                                                                                                                                                                                      |
| `mise run infra:up`                                                                                                                | 0         | `eachform-postgres-1` and `eachform-objectstore-1` healthy                                                                                                                                                                                                                                                                                                                     |
| `mise run management:test`                                                                                                         | 0         | 147 tests run, 147 passed, including api_studio 4/4 and studio_drafts 2/2                                                                                                                                                                                                                                                                                                      |
| `mise run refapp:test`                                                                                                             | 1, then 0 | First run: 106/107. `eachform.db.test.ts` read the contract from `../../eachform/contracts/`, but the kept directory is `adaptive/contracts/`. After that one-line fix: 14 files, 107/107. oxlint and oxfmt are clean on the fixed file                                                                                                                                        |
| `mise run e2e:browsers`                                                                                                            | 0         | Chromium present                                                                                                                                                                                                                                                                                                                                                               |
| `mise run build-worker:test`                                                                                                       | 0         | 47/47. The task built `eachform-build-worker:dev` = `sha256:04fa1daa5665a280a7794297b2b4e50ac7fd5794d38af638bad5dad35219f727`                                                                                                                                                                                                                                                  |
| `mise run e2e`                                                                                                                     | 0         | 6 files, 43/43, first attempt                                                                                                                                                                                                                                                                                                                                                  |
| `mise run e2e:managed`, attempt 1                                                                                                  | 1         | 13/14. Studio 6/6. Phase 3 scenario `e: expiry` failed after a wall-clock step (see "WSL2 wall-clock steps")                                                                                                                                                                                                                                                                   |
| `mise run e2e:managed`, attempt 2                                                                                                  | 0         | 2 files, 14/14. Atomic activation 2→3: 4002 requests (SDK 2182, REST 890, slot 930), 0 failed. Phase 3 timings in ms: a install 20946, b atomic 20176, c rollback 4645, e expiry 106852                                                                                                                                                                                        |
| `mise run runtime:image`                                                                                                           | 0         | `eachform-runtime:dev` = `sha256:532e97630d78c029502b1655546fa955b1cdfb7967770884d53b82f926bcedab`                                                                                                                                                                                                                                                                             |

The `refapp:test` fix touched only `apps/reference-field-service/src/server/eachform.db.test.ts`.
Neither `e2e` nor `e2e:managed` runs that file, and both had already passed on this tree, so they
were not rerun.

`ts:fmt` fails only on `docs/eachform-self-service-implementation-plan.md` and
`docs/plans/Final-implementation-plan-review.md`. Both are untracked plan documents that predate
this work. They stay unformatted and outside the implementation commits, which is why the oxfmt
check is also recorded without them.

### CLI and SDK packages

- **CLI.** `packages/cli/package.json` has the bin map `{"eachform":"./dist/bin.js"}`.
  `eachform --help`, `eachform --version` and `eachform help` exit 0 and print
  `eachform 0.0.0 (protocol 1)`. The `adaptive` bin is gone, as intended, and the help text names
  only `EACHFORM_*` variables.
- **SDK exports.** Every `exports` entry of the six `@eachform/*` packages (cli, guest, protocol,
  react, server and its `studio`, `tls`, `testing` and `storage/*` subpaths) resolves and imports
  under node, from `dist/` and with the `@eachform/source` condition. The exception is
  `@eachform/react` from source, because node cannot load `.tsx`. No export name contains
  `adaptive`. The Eachform names are `createEachformServer`, `EachformServer`,
  `EachformConfigError`, `EachformProvider`, `EachformSlot` and `EACHFORM_REQUEST_HEADER`. From
  the reference app, `@eachform/server/studio` resolves to `packages/server-sdk/dist/studio.js`.

## Pass 2 (after the M1 fixes, before the rename)

Every gate passed on the first attempt except `ts:fmt`, which failed only on the two plan
documents:

- `check`: rust:test 358, ts:test 2876, protocol features 67. Clippy, rustfmt, lint, deny,
  typecheck and both app builds clean.
- `management:test` 147/147, `refapp:test` 107/107, `build-worker:test` 47/47.
- `e2e` 43/43 and `e2e:managed` 14/14 (Phase 3 8, Studio 6).
- Both CLI names (`eachform` and the then-alias `adaptive`) and every SDK export worked.

Pass 1, before those fixes, found the defects listed below.

## Studio behavior and the tests that verify it

| Behavior                                                                         | `api_studio.rs`                                                         | `studio_drafts.rs`                                                                   | `studio.e2e.ts` (real stack)                                                                      |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Mapped admin opens Studio without another login; the browser never sees tokens   |                                                                         |                                                                                      | Chromium on `/studio`; no request to management; broker token absent from the page                |
| Fixture save and read, idempotent per tenant, stable identity                    |                                                                         | `a_fixture_draft_is_idempotent_and_visible_only_in_its_tenant_scope`                 | Save in the browser, retry 200 with the same draft, read back                                     |
| Second tenant cannot read a draft by known draft or feature ID                   |                                                                         | 404 for another tenant, environment and app                                          | Same bytes as an unknown ID, through the relay and the control plane                              |
| No build, report or bytes for a tenant draft                                     |                                                                         | Provider routes, worker lease and runtime blob refuse; DB checks                     | No Studio build/report route; provider build and runtime blob 404 for the tenant slug/digest      |
| Secrets stored as hashes; nonce replay refused; session used once                | `studio_exchanges_hash_secrets_and_deny_nonce_and_session_replay`       |                                                                                      | 409 on a replayed nonce; 200 then 401 for one session                                             |
| API tokens refused at bootstrap                                                  | Runtime, owner and worker tokens get 403 at exchange                    |                                                                                      | Engineer and publisher tokens 403; a host API token at the relay 403, alone or with a cookie      |
| Exchange bound to broker environment, mapped tenant and delegated admin role     | `studio_limits_exchange_to_broker_environment_and_delegated_admin`      |                                                                                      | Unmapped tenant and member role 403; a Studio session cannot exchange                             |
| Session expiry                                                                   | `studio_checks_expiry_and_revocation_before_each_use` (travelled clock) |                                                                                      | Unused session 401 after the wall clock passes `expiresAt`                                        |
| Wrong origin, cross-site fetch, missing CSRF header, unlisted operation or query |                                                                         |                                                                                      | 403 for the origin, fetch-metadata and CSRF cases; 404 for an unlisted operation; 400 for a query |
| Host role downgrade, tenant opt-out and host logout cut off the next request     | Tenant disable (control plane)                                          |                                                                                      | Downgrade and logout 403 `studio_author_required`; opt-out 403 `studio_not_enabled`               |
| Broker revocation                                                                | Revocation before each use                                              |                                                                                      | Console revoke: relay 503, exchange 401, a session issued before it 401                           |
| Provider issuance and opt-in permissions                                         | `provider_owner_can_issue_brokers_and_opt_in_mapped_tenants`            |                                                                                      | Owner issues the broker and opts tenants in through the Console                                   |
| Provider draft, build, install and rollback unchanged                            |                                                                         | `provider_and_worker_paths_preserve_the_provider_lifecycle_and_refuse_studio_drafts` | `phase3.e2e.ts` scenarios a to h                                                                  |

`packages/server-sdk/src/studio.test.ts` covers the relay in isolation: server-only tokens, the
operation allowlist, the empty POST body stream, origin, token and body refusal, reauthorization
after a downgrade, uniform missing responses, and the plaintext and redirect rules.

## Defects found and fixed

| Defect                                                                                                                                                                               | Fix                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| The Studio relay refused a POST that carried a body stream, which Next.js passes even when the body is empty                                                                         | The relay accepts an empty stream and still refuses any body bytes; regression test in `studio.test.ts`     |
| `clippy::large_futures` in `actions/studio_drafts.rs` and its handler failed `rust:lint`                                                                                             | `Box::pin`                                                                                                  |
| `studio_drafts.rs` expected 422 where the 1 KiB body limit answers 413. Its provider install `PUT` lacked `collections`, so validation answered 422 before the ownership check could | Assert 413 for the oversized body and 422 for a spoofed tenant; add `collections: []` so the 404 is reached |
| `build-guard.test.ts` expected the old `@adaptive/protocol` message                                                                                                                  | Expects `@eachform/protocol`; the retired `@adaptive/guest` import is refused                               |
| oxfmt, oxlint and rustfmt findings in the Studio UI, relay, tests and draft actions                                                                                                  | Formatted and fixed                                                                                         |
| `apps/management/src/actions/credentials.rs` line 1 carried a Windows encoding artifact                                                                                              | Removed                                                                                                     |
| The audit page did not show `tenant_actor` entries                                                                                                                                   | Shown                                                                                                       |
| The Studio expiry e2e slept 62 s on the monotonic clock, which on this host can be fewer than 60 wall-clock seconds                                                                  | Wait until the wall clock passes the session's `expiresAt`                                                  |
| After the rename, `eachform.db.test.ts` looked for the contract under `eachform/contracts/`                                                                                          | Points back at the kept `adaptive/contracts/` directory                                                     |

## The rename

Adaptive is now Eachform throughout, with no aliases:

- Packages, the CLI and the SDK API: the `@eachform/*` packages, the `eachform` bin and the
  `Eachform*` exports. There is no `adaptive` bin, no `ADAPTIVE_*` fallback, no `Adaptive*`
  export and no `@adaptive/guest` import.
- Rust crates and binaries: `eachform-runtime`, `eachform-protocol`, `eachform-build-worker` and
  `eachform-keytool`.
- Images and container paths: `eachform-runtime:dev`, `eachform-build-worker:dev`,
  `/opt/eachform` and `/etc/eachform`.
- Databases and roles: `eachform_control`, `eachform_runtime`, `eachform_control_test` and
  `eachform_control_e2e*`.
- Commands, logs and routes: `eachform:seed-dev`, `eachform.*` log events, and the reference app's
  `/api/eachform/{slots,submit,studio}` routes and `src/server/eachform.ts` and
  `eachform-context.ts` modules.

The build-worker toolchain record and image id change with the rename: `sha256:1f8de93c…` before,
`sha256:04fa1daa…` after.

`git grep -i adaptive` found 812 lines. It excluded `docs/phase*`, `docs/plans`, `docs/spec`,
`docs/adr`, `pnpm-lock.yaml` and the untracked plan document, and included untracked files.
Every hit falls in one of the categories below.

| Kept on purpose                | Why                                                                                                                                                                                                                                                |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protocol and signed identity   | Schema ids `https://adaptive.invalid/protocol/v1/…` and document types such as `adaptive/installation-snapshot`; signature domains `adaptive-signature-v1` and `adaptive-response-v1`; HKDF labels; `x-adaptive-*` headers; `adp_*` token prefixes |
| Stored data                    | `adaptive/v1/` storage keys, the `adaptive` Postgres schema (`adaptive.feature_storage`), the `adaptive_storage` SQLite table, the `{adaptive}` Redis prefix, `~/.config/adaptive`                                                                 |
| Configuration file conventions | `adaptive.local.json`, `adaptive.policy.json` and the `apps/reference-field-service/adaptive/` contracts directory                                                                                                                                 |
| Artifact digests               | Guard bundler namespaces `adaptive-entry`, `adaptive-feature` and `adaptive-guest`                                                                                                                                                                 |
| Schema description prose       | Editing a description changes schema bytes                                                                                                                                                                                                         |
| Applied migrations             | Migrations are forward-only: the trigger functions `adaptive_refuse_change()` and `adaptive_artifact_guard()`, and `migrations/0005_adaptive_feature_storage.sql` with its comments                                                                |
| Browser storage                | The Console's `adaptive.theme` key                                                                                                                                                                                                                 |
| Test seeds                     | `adaptive test key …` in `crates/protocol/tests/signatures.rs` derives committed fixtures; a test asserts the retired `@adaptive/guest` import is refused                                                                                          |
| References to the spec         | Links to `docs/spec/eachform-software-implementation-plan.md`                                                                                                                                                                                      |

Follow-up, stale prose to update together with a deliberate schema revision:

- `protocol/schemas/public-key.schema.json` names `adaptive-keytool`.
- `submit-request.schema.json` names `POST /api/adaptive/submit`.
- `source-bundle.schema.json` names the CLI `adaptive feature push`.
- `common.schema.json` says "adaptive protocol v1".
- The above are mirrored in `packages/protocol/src/generated/`.
- The `$comment` in `protocol/fixtures/signing/vectors.json` names `@adaptive/protocol/signing`
  and `adaptive_protocol::signing`.
- `protocol/fixtures/valid/build-report/failed.json` has the message "only @adaptive/guest can be
  imported".
- The comments in the reference app's migration 0005 name `@adaptive/server/storage/postgres` and
  `src/server/adaptive.ts`.

## Protocol identifiers (follow-up on `main`)

After the merge, the identifiers the rename had kept were renamed too (ADR-0013). That covered:

- schema `$id`s and signed payload types
- the `eachform-signature-v1` and `eachform-response-v1` prefixes and the HKDF labels
- `x-eachform-*` headers and `efm_*` token prefixes
- the `eachform/v1` storage key root, plus the storage schema, table and Redis names
- the guard bundler namespaces
- `~/.config/eachform`, and the `eachform.local.json` and `eachform.policy.json` file names
- the reference app's `eachform/contracts` directory

Derived fixtures were regenerated: Rust-signed vectors, the Node-signed envelope, response-MAC
vectors, including the invalid cases derived from the valid signature, and fixture digests.

Applied migrations are unchanged. Two forward migrations rename what they created: management
`2026_12_03_000009` (trigger functions) and reference app `0006` (storage schema). They and
`eachform.db.test.ts`, which checks 0005's DDL, are the only non-historical `adaptive` text left.

While running the gate, `runtime_api` "uppercase nonce" turned out to be flaky. The test nonce is
hex of the process ID, the nanoseconds and a counter, so it can be digits only, and upper-casing
it then changes nothing. The test now forces a letter.

| Command (same environment, infra recreated before pass 3)  | Exit | Result                                                                                                        |
| ---------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------- |
| `mise run --continue-on-error check`                       | 1    | `ts:fmt` on the two untracked plan documents, and the nonce flake above (fixed; `runtime_api` 14/14 on rerun) |
| `pnpm exec oxfmt --check .` without the two plan documents | 0    | 1424 files                                                                                                    |
| `mise run management:test`                                 | 0    | 147/147                                                                                                       |
| `mise run refapp:test`                                     | 0    | 107/107                                                                                                       |
| `mise run build-worker:test`                               | 0    | 47/47                                                                                                         |
| `mise run e2e`                                             | 0    | 43/43                                                                                                         |
| `mise run e2e:managed`                                     | 0    | 14/14 (Phase 3 and the Studio gate), first attempt                                                            |

## WSL2 wall-clock steps

On this host the wall clock steps backwards against the monotonic clock. A probe that compared
`Date.now()` with `performance.now()` every 100 ms logged steps of −550 to −830 ms, in pairs, about
every 29 s: 32 steps in about 16 minutes, and 16 to 22 during each managed run.
`systemd-timesyncd` is active and the clocksource is `tsc`.

These steps caused the only flakes:

- Pass 1, `e2e`. `phase2.e2e.ts` failed 7 tests: its runtime rejected requests with
  `timestamp before the runtime started` for up to about 0.8 s after a step. Reruns passed.
- Pass 3, `e2e:managed` attempt 1. The lease ended at `notAfter` 02:30:10Z, and the runtime
  reported `expired` and refused the REST completions at 02:30:10.24–10.29. Steps of −824 and
  −642 ms followed. The runtime's next log line is stamped
  `02:30:09.412810Z guard evaluated … generation=6 outcome="allowed"`: with its clock back before
  `notAfter`, the browser completion went through, so the expected failure alert never appeared.
  Attempt 2 passed.

For the runtime's owners: both the start-time freshness check and the lease expiry compare against
the wall clock, so a backwards step can briefly re-admit what had been refused. Lease expiry is now latched
per generation (`7694400`, `m2-slice1-report.md`); the freshness check is unchanged. For this machine:
stop one of the two time-sync sources in WSL.

## Remaining gaps

- Closed in `a6ab356` (`m2-slice1-report.md`): tenant switch within one host session is now
  exercised, and it exposed a stale-tab bug that is fixed.
- The build-worker toolchain digest and image id changed with the rename (see "The rename").
  Artifacts built before the rename record the old toolchain.
- The `@eachform/source` condition of `@eachform/react` cannot be loaded by plain node (`.tsx`);
  bundlers and vitest load it.

## History: the first attempt was blocked on Windows

The first attempt ran from Windows. It could not start WSL (`Wsl/E_ACCESSDENIED`) or reach Docker
(`npipe:////./pipe/dockerDesktopLinuxEngine` access denied). Its only evidence was Windows-side
syntax, SQL and simulated-relay checks. Those checks are superseded by the Linux runs above.
