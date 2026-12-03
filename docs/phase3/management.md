# Phase 3: management registry (P3-M)

**Date:** 2026-12-03 · **Branch:** `wp/p3m-management-registry` · **Spec:** §3, §6, §7, §8, §10,
§11, §15 · **Contracts:** [phase3-shared-contracts.md](../plans/phase3-shared-contracts.md) §2–§9 ·
**ADRs:** 0002, 0008, 0010

The control plane now has the registry's domain and its machine API. An engineer registers a
contract and pushes a draft, the build worker leases and completes the build, a publisher approves
the exact artifact digest (which signs it) and installs it for a mapped tenant, and each
desired-state change publishes a new signed snapshot generation and installation index that
runtimes sync and acknowledge. Every state change is audited.

Signing goes through a local `EnvelopeSigner` boundary. **Until P3-P merges SLH-DSA envelopes into
`crates/protocol`, no real signer exists**: without keys the app fails closed (503 on approval,
the snapshot outbox stays pending), and tests use a `TestSigner` whose "signature" is a SHA-256 of
the signing input. Wiring the real signer is the follow-up once P3-P lands.

## Versions

Same as Phase 0 ([laravel-rust.md](../phase0/laravel-rust.md)): `laravel-rust` =0.1.4, Rust 1.100.1,
Postgres 18.7, SeaweedFS 4.56. New dependency: `base64` =0.23.1 (already in the tree through
laravel-rust). `adaptive-protocol` (path) and `sha2` are now management dependencies too.

## Schema

Forward-only migrations `database/migrations/2026_12_03_00000{0..3}_*.rs`. UUIDv7 keys (the
existing convention), `timestamps()`, foreign keys with `NO ACTION` deletes (G7), typed enums
stored as text.

| Table                           | Key constraints and notes                                                                                                                                                                                                                       |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memberships` (existing)        | `role` ∈ owner, engineer, publisher, viewer (`Role::allows(Ability)`)                                                                                                                                                                           |
| `environments`                  | unique (application, name); `lease_seconds` CHECK 60 s–30 d and ≥ 1 h unless `is_test`; `last_generation`; `active_contract_id` → contract_snapshots (one active per environment by construction)                                               |
| `credentials`                   | `kind` user_token / runtime / build_worker with a CHECK on which scope ids each kind carries; `token_hash` CHAR(64) unique (SHA-256 hex only); `prefix` for display; `scopes` JSON; `expires_at`, `revoked_at`, `last_used_at`                  |
| `blobs`                         | `digest` primary key, `size`: what the blob store holds (`blobs/sha256/<hex>`)                                                                                                                                                                  |
| `contract_snapshots`            | unique (environment, digest); `bundle` JSONB; immutable (trigger)                                                                                                                                                                               |
| `features`                      | unique (application, slug); created on first push                                                                                                                                                                                               |
| `feature_drafts`                | unique (feature, revision) and (feature, source_digest); source bundle stored as a blob under `source_digest`; immutable (trigger)                                                                                                              |
| `build_runs` (extended)         | state machine queued/leased/running/succeeded/failed/cancelled/expired; environment, feature, draft, contract snapshot, `input_digest`, `max_attempts`, `lease_token_hash`, `lease_expires_at`, `worker_id`, `artifact_digest`, `report_digest` |
| `build_run_blobs`               | unique (build_run, digest) → blobs: what the worker uploaded under a lease                                                                                                                                                                      |
| `artifacts`                     | `digest` unique (object digest of the descriptor); `descriptor`, decoded `manifest`, declared `collections`; one-time approval (`approved_by`, `approved_at`, `envelope_digest`); trigger refuses any other change                              |
| `artifact_files`                | unique (artifact, path) → blobs, including the build report; routes runtime blob downloads; immutable                                                                                                                                           |
| `external_tenants`              | unique (environment, external_id): the explicit tenant mapping                                                                                                                                                                                  |
| `installations`                 | unique (environment, tenant, feature); desired artifact, `previous_artifact_id`, grants, collections, `desired_state` enabled/disabled; observed generation/artifact/time                                                                       |
| `deployment_snapshots`          | unique (environment, generation); snapshot and index envelope blob digests, `snapshot_digest`, `content_digest` (no-op detection), `contract_digest`, payload, `issued_at`, `not_after`, `reason` change/reissue; immutable                     |
| `deployment_snapshot_artifacts` | which artifacts each generation references (runtime download authorization)                                                                                                                                                                     |
| `runtime_instances`             | unique (environment, instance_id); last ack: state, generations, snapshot, error, kill switch, `last_seen_at`                                                                                                                                   |
| `audit_events`                  | append-only (trigger refuses UPDATE and DELETE): actor, action, organization/application/environment ids, subject, previous/current summaries, reason, trace id                                                                                 |
| `outbox_messages`               | unique `idempotency_key`; `delivered_at`; written in the same transaction as the desired-state change it records                                                                                                                                |

**Token hashing.** Tokens are `adp_{u,r,b}_` plus 44 random alphanumerics from the OS CSPRNG
(`laravel::str::random`, ~262 bits). Only `sha256(token)` is stored. With that much entropy a slow
password hash adds nothing (there is no dictionary to search), and a fast hash lets the lookup use
the unique index; the stored hash is then compared again in constant time. Build lease tokens are
handled the same way.

## Machine API (`/api/v1`)

Bodies are read raw and decoded strictly (I-JSON via `adaptive_protocol::parse_strict`, then closed
`deny_unknown_fields` types or the protocol's four-stage document check), with per-route size caps.
`x-trace-id` (32 lower-case hex) is recorded in audit events; a missing or malformed one is replaced.
Errors are JSON `{ "message" }`: 401 unauthenticated, 403 wrong kind/scope/role, 404 outside the
caller's scope, 409 state conflict, 413 too large, 422 invalid, 503 signer unavailable.

| Method and path                                                       | Credential, scope, role                            | Result                                                                     |
| --------------------------------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------- |
| `POST /apps/{app}/environments/{env}/contracts`                       | user token, `contracts:write`, engineer/owner      | 201 `{id, digest}`; 200 for a known digest                                 |
| `POST /apps/{app}/environments/{env}/contracts/{digest}/activate`     | user token, `contracts:write`, publisher/owner     | 204; publishes a generation                                                |
| `POST /apps/{app}/features/{feature}/drafts` (≤ 2 MiB)                | user token, `drafts:write`, engineer/owner         | 201 `{revision, sourceDigest}`; 200 for identical source                   |
| `POST /apps/{app}/features/{feature}/drafts/{revision}/builds`        | user token, `builds:write`, engineer/owner         | 201 `{buildRunId, state}`; same run for the same draft + contract          |
| `GET /builds/{id}`                                                    | user token, any member                             | `{id, state, attempts, artifactDigest?, report?}`                          |
| `POST /builds/{id}/approve`                                           | user token, `releases:approve`, publisher/owner    | signed artifact envelope; idempotent                                       |
| `PUT /apps/{app}/environments/{env}/installations/{tenant}/{feature}` | user token, `installations:write`, publisher/owner | installation view                                                          |
| `POST …/installations/{tenant}/{feature}/disable` and `/rollback`     | user token, `installations:write`, publisher/owner | installation view; `{reason}` required                                     |
| `POST /build-worker/lease`                                            | build worker, `build:lease`                        | lease (contracts §9) or 204                                                |
| `POST /build-worker/builds/{id}/heartbeat`                            | build worker, `build:lease`                        | `{leaseExpiresAt}`; 409 if the lease is lost                               |
| `PUT /build-worker/builds/{id}/blobs/{digest}` (≤ 16 MiB)             | build worker + `x-adaptive-lease-token` header     | 204                                                                        |
| `POST /build-worker/builds/{id}/complete`                             | build worker, `build:lease`                        | 204; repeated identical completion 204, contradicting one 409              |
| `GET /runtime/snapshots/latest`                                       | runtime, `runtime:sync`, own environment           | `{snapshot, index}` + `ETag`; 304 on `If-None-Match`; 404 if none          |
| `GET /runtime/artifacts/{digest}`                                     | runtime, own environment                           | envelope, only if one of the newest 10 generations installs it             |
| `GET /runtime/blobs/{digest}`                                         | runtime, own environment                           | bytes of a file/report of such an artifact or such a generation's contract |
| `POST /runtime/ack`                                                   | runtime, own environment                           | 204; upserts the instance, records observed state per installation         |

Notes for P3-B, P3-R and P3-S (open until P3-P's canonical bodies land):

- **Completion `report`** is a blob reference `{digest, size}` that the worker uploaded first;
  the report document must have `protocol: 1` and the completion's outcome.
- **Blob uploads** carry the lease token in `x-adaptive-lease-token` (the body is the blob).
- **Descriptor checks:** closed object; `app`, `feature`, `source.digest`, `contract.digest` and
  `build.buildRunId` equal the leased run; `build.report` equals the completion's report;
  `manifest` is `files["manifest.json"]`; every file was uploaded under this build with that digest
  and size; paths are relative, ≤ 4 deep, `.json`/`.wasm`; the manifest passes the protocol's
  `feature-manifest` checks, its id/version match, and every file it references is in `files`
  with the same digest. A JSON file's digest here is the digest of the uploaded bytes.
- **Ids** are UUIDv7 strings (the contracts' examples say ULID).
- **Ack:** `state ∈ active|expired|unknown|error`; observed installation state is recorded only
  for `active` acks that name a generation and snapshot digest of the environment.

## Domain services (for P3-U)

Business logic is in `apps/management/src/actions/`; handlers only resolve the caller and call
these. Inertia handlers get a caller with `Member::of(&user, organization_id)` (404 for
non-members, no token limits) and a `Trace::new()`; `ApplicationPolicy` gives the same role checks
as `#[policy]` abilities (`view`, `register_contracts`, `activate_contracts`, `push_drafts`,
`start_builds`, `approve`, `install`, `manage_credentials`).

| Module                         | Functions                                                                                             |
| ------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `actions::access`              | `Member { of, can, authorize, application, application_by_id, environment, actor }`, `Trace`, `Actor` |
| `actions::environments`        | `create_application`, `create`, `set_lease`, `map_tenant`                                             |
| `actions::credentials`         | `issue_user_token`, `issue_runtime`, `issue_build_worker`, `revoke`, `authenticate`, `member_of`      |
| `actions::contracts`           | `register` (bytes → snapshot, created), `activate`, `active`, `find`                                  |
| `actions::drafts`              | `push` (bytes → draft, created; the web upload sends the same JSON bundle), `source`, `find_feature`  |
| `actions::builds`              | `queue`, `find`, `view`                                                                               |
| `actions::releases`            | `approve`                                                                                             |
| `actions::installations`       | `put`, `disable`, `rollback`, `view`, `summary`, `require_compatible`                                 |
| `actions::snapshots`           | `enqueue`, `deliver`, `deliver_pending`, `publish`, `reissue_due`, `latest`                           |
| `actions::runtime_sync`        | `latest`, `artifact`, `blob`, `ack`, `environment_of`                                                 |
| `actions::build_worker`        | `lease`, `heartbeat`, `upload`, `complete`, `expire_stale_leases`                                     |
| `actions::audit`               | `record(actor, trace, Change)`                                                                        |
| `support::{blobs,digest,json}` | content-addressed store, digests and constant-time compare, strict decoding                           |
| `services::signer`             | `EnvelopeSigner`, `PayloadType`, `signing_input`, `envelope`, `resolve`                               |

## Publisher, outbox and reissue

1. A desired-state change (contract activation, installation put/disable/rollback) writes its
   audit event and an `outbox_messages` row in one transaction, and dispatches
   `jobs::PublishSnapshot { environment_id }`, which the framework pushes only after commit.
2. `snapshots::deliver` locks the environment row (`SELECT … FOR UPDATE`), takes the pending
   messages, and publishes from the current state: enabled installations of approved artifacts
   sorted by (tenant, feature), the sorted, de-duplicated artifact digests, and the active
   contract's digest. If the content digest equals the newest generation's and that generation
   has used less than half its lease, nothing is published. Otherwise the next generation
   (`max(last_generation, newest) + 1`) is signed (snapshot, then index with the snapshot's object
   digest and per-tenant guarded hooks), stored as blobs and recorded. `UNIQUE (environment,
   generation)` backs the lock. The messages are marked delivered in the same transaction, so a
   duplicate job finds nothing to do; a failed one (for example 503, no signer) leaves them
   pending for the job's retries (5 tries, backoff 5 s, 30 s, 2 min) and for the sweep.
3. **Reissue (ADR-0008):** `snapshots::reissue_due` republishes unchanged content as a new
   generation once the newest one has used half its lease. Rollback is a new generation pointing
   at the previous artifact.
4. The framework scheduler exists in 0.1.4 (`#[schedule::tasks]`), so `src/console/mod.rs`
   schedules every minute, with `without_overlapping` on the database cache:
   `snapshots-reissue`, `snapshots-deliver` (outbox sweep) and `builds-expire-leases`. The same
   logic runs as console commands `snapshots:reissue`, `snapshots:deliver` and
   `builds:expire-leases`. Run the scheduler with `schedule:work` locally (or `schedule:run`
   from cron every minute) next to `queue:work`: `mise run management:work` does both.

## Local use

```sh
mise run infra:up
mise run management:seed     # migrates, then prints ADAPTIVE_{ENGINEER,PUBLISHER,RUNTIME,BUILD_WORKER}_TOKEN once
mise run management:serve    # MANAGEMENT_PORT (default 8000)
mise run management:work     # queue worker + scheduler
```

`adaptive:seed-dev [--lease-seconds N]` is idempotent: organization `acme`, users
`{owner,engineer,publisher,viewer}@acme.test` (password `password`), app `fieldservice`, test
environment `development` (default 24 h lease; test environments accept ≥ 60 s), tenants
`tenant-a`/`tenant-b`. Each run revokes the tokens it minted before and prints new ones. It refuses
to run with `APP_ENV=production`.

Smoke run against a real server and the database queue (2026-12-03, this stack): contract 201,
activate 204 (publication job queued, then retried with "Signing keys are not configured"),
draft 201, build 201, lease returned the run with the source bundle, runtime `latest` 404, a
runtime token on the lease endpoint 403. Audit rows carried the `x-trace-id` sent.

## Framework gaps and adapters

| ID  | Gap (laravel-rust 0.1.4)                                                                                                                                        | What we did                                                                                                                                                                                                                        |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | `RequestGuard` resolves one `Authenticatable` user type; two of our three credential kinds are not users                                                        | Narrow adapter `src/http/api.rs`: handlers take `Request` and call `api::member` / `api::runtime` / `api::build_worker`, which use `request.bearer_token()`, a hashed lookup and kind/scope checks. The session guard is untouched |
| M2  | No documented way for a handler to stream a request body; `Request` buffers it (default 2 MB)                                                                   | Per-route `LimitBody` (16 MiB blob uploads, 2 MiB bundles) and in-code caps; objects are written to S3 with `put`. Responses (blobs) are also buffered                                                                             |
| M3  | With `QUEUE_CONNECTION=sync`, a job dispatched in a transaction runs at commit and its error surfaces as `AfterCommitError` (500) although the change committed | Deployments use the database queue (as `.env.example` does); `management:*` tasks set it. The test that exercises a failing publish uses the database queue                                                                        |
| M4  | The schema builder has no triggers or multi-column conditional check constraints                                                                                | Raw SQL through `db::query!(tx, …)` inside the migrations (credential kind CHECK, lease CHECK, immutability triggers)                                                                                                              |
| M5  | Test isolation is one uncommitted transaction (Phase 0 G5): concurrent publishes in a test share its connection                                                 | The concurrency test runs three publishes with `tokio::join!` and checks one wins plus the unique backstop; cross-process lock contention is covered by `FOR UPDATE` and the constraint, not by a multi-process test               |
| M6  | `without_overlapping` needs a shared cache; the default in a missing `.env` is `memory`                                                                         | `schedule.use_cache("database")`                                                                                                                                                                                                   |

## Requests to other packages

- **P3-P:** a Rust `EnvelopeSigner` (file keys) and envelope verification; canonical schemas for
  the source bundle, descriptor, build report, snapshot, index, ack and the build-worker bodies
  (including the report reference and the lease-token header above); the constrained semver
  matcher in `adaptive-protocol` (management carries a copy of the runtime's in
  `support/semver.rs`); whether ids are UUID or ULID.
- **Root:** none beyond the two commits here (`base64` workspace dependency; `management:*` tasks).

## Gates

- `mise run check`: see the final report of this work package.
- `mise run management:test` on the `adaptive-p3m` stack: 82 tests.
