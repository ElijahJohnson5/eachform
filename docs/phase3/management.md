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

## Management UI (P3-U)

**Branch:** `wp/p3u-management-ui`. The spec §6 screens as Inertia React pages on the domain
services above, for an engineering-led design partner (not an IDE).

### Screens

All under `/orgs/{org}` (`src/routes/web.rs`), in an organization layout with a switcher,
organization / application / environment navigation, breadcrumbs, a skip link and flash toasts.

| Screen                                                                                                                                                                                      | Page component             | Who acts                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | -------------------------------------------- |
| Applications (register)                                                                                                                                                                     | `organizations/Show`       | owners register                              |
| Application: environments (create), features                                                                                                                                                | `applications/Show`        | owners create environments; engineers upload |
| Environment status: desired generation, runtimes (active vs desired, state, last error, last ack, kill switch), pending publications, lease, tenant mappings                                | `environments/Show`        | owners set the lease; publishers map tenants |
| Runtime credentials (issue once, revoke)                                                                                                                                                    | `environments/Credentials` | owners                                       |
| Integration guide (env vars, runtime flags, SDK snippet, trust root; no secrets)                                                                                                            | `environments/Guide`       | everyone reads                               |
| Contracts: versions, active marker, register (paste or file), activate                                                                                                                      | `contracts/Index`          | engineers register, publishers activate      |
| Contract: slots, resources, actions, hooks, components, permissions with schemas and examples                                                                                               | `contracts/Show`           | —                                            |
| Feature: drafts, builds, releases with test evidence, approval, upload                                                                                                                      | `features/Show`            | engineers upload, publishers approve         |
| Draft: source viewer, manifest template, start a build                                                                                                                                      | `drafts/Show`              | engineers build                              |
| Diff between two revisions (line diff in the browser, bounded)                                                                                                                              | `drafts/Diff`              | —                                            |
| Preview of a draft or artifact                                                                                                                                                              | `previews/Show`            | everyone (simulated only)                    |
| Build: stages, diagnostics, acceptance tests, artifact files and digests, reproducibility, approval signature (key ids)                                                                     | `builds/Show`              | publishers approve                           |
| Installations: tenant × feature, desired vs acknowledged, generation that carried the change, install (artifact + subset of grants and collections), disable, roll back, each with a reason | `installations/Index`      | publishers                                   |
| Audit log: filters (application, environment, action prefix, actor, trace id), pages                                                                                                        | `audit/Index`              | everyone reads                               |
| CLI tokens (issue once, revoke; owners see everyone's)                                                                                                                                      | `tokens/Index`             | every member for their own                   |
| Members and roles (add, change role, remove; last owner kept)                                                                                                                               | `members/Index`            | owners                                       |

Deferred: contract diff and compatibility (Phase 4: a placeholder on the contracts page),
build-worker credentials in the UI (platform-wide, so console only: an organization owner must not
mint a credential that leases every organization's builds), email invitations (adding an unknown
email creates the user with a one-time password, outside production only), and a mobile
navigation drawer (below `md` only the organization switcher shows in the header).

### Authorization

Handlers resolve the organization from the path slug through `Member::of` (`src/http/web.rs`):
a non-member gets 404 whether or not the organization exists. Each handler then calls a domain
service, which authorizes by role (`Member::authorize`); the abilities sent with every page
(`org.can`) only decide which controls show. Refusals of the input (409, 413, 422, and 503 while
signing is not configured) become form errors on a field (`web::on_field`); 403 and 404 render the
error page. Membership changes are owner-only in `actions::members` (not an `Ability`, to leave
P3-M's role table alone). Mutating routes are in the `web` group, so `PreventRequestForgery`
applies (Inertia sends `X-XSRF-TOKEN`).

Secrets are shown once: issuing a token, a runtime credential or a temporary password renders the
page from the `POST` itself, with history encryption, instead of flashing the secret through the
session; reloading the URL is a plain `GET` without it. Approval signatures are shown as the
envelope digest, key id, algorithm and certifying root, never the signature bytes.

### Preview isolation

The preview uses the production renderer (`@adaptive/react`'s `AdaptiveProvider` and
`FeatureSlot`) with a **simulated browser client** (`resources/js/lib/preview.ts`):

- `fetchSlot` answers from fixture data; there is no endpoint and the client never calls `fetch`
  (tested with `fetch`, `XMLHttpRequest` and `sendBeacon` spies).
- Form submits and button presses become a log of what the host SDK would do: the record write
  (collection, id, expected version, values) and the action with its input resolved from literals,
  `slot.*`, `form.*` and `data.*` the way the SDK resolves them. A simulated save updates the
  in-memory fixture record only.
- Panels render in their **own React root inside a shadow root**
  (`components/preview/preview-surface.tsx`): feature content is declarative (no code runs), and
  the separate root keeps it out of the management app's React tree, context (Inertia router, page
  props) and styles. The only client it can reach is the simulated one, so nothing in a preview can
  call the management API or a host with the session cookie. A sandboxed cross-origin iframe would
  add a process boundary; it was not needed for a declarative renderer and is the next step if
  previews ever run feature code.
- Fixtures: defaults from the active contract's slot context and resource output schemas (records
  start as `null`), or the slot context of a `tests/acceptance.json` UI case (the build worker's
  format: `{name, slot, slotContext, expect: {panel}}`); editable as JSON and checked server-side
  against the contract (`POST …/fixture-checks`, `actions::previews`: jsonschema with the
  linear-time `regex` engine, bounded, messages masked).

### Web upload

`<input type="file" webkitdirectory>`: the browser reads the picked directory and posts the same
JSON source bundle the CLI pushes to `POST …/features/{feature}/drafts` (raw body, 2 MiB
`LimitBody`, CSRF), which calls `drafts::push`. Client pre-checks (`lib/source-bundle.ts`) mirror
the protocol's container rules (paths, extensions, 64 files, 256 KiB each, 1 MiB total, UTF-8,
`feature.json` and its id, case-insensitive clashes, file-vs-directory clashes) and skip
dependencies, build output, hidden and package/tsconfig files; the server validates
authoritatively.

### Frontend

React 19 + TypeScript + Tailwind v4 with shadcn-style components (copied source on `radix-ui`).
`@adaptive/react` is a workspace dependency resolved from its TypeScript source through the
`@adaptive/source` condition (Vite and tsc), so no prebuilt `dist/` is needed. UI tests run with
vitest in jsdom with Testing Library (`apps/management/vitest.config.ts`, a project of the root
config): upload pre-checks, the bounded diff and its view, preview rendering and that simulated
actions never touch the network, the approval dialog's digest, and secrets shown once.

### Smoke (2026-12-03, `adaptive-p3u` stack)

`mise run management:seed`, then `APP_URL=http://localhost:8491 mise run management:serve`, then a
Playwright script (Chromium from `mise run e2e:browsers`) through the main flow: an engineer
signs in, picks the organization, registers the reference contract by pasting it; a publisher
activates it; the engineer uploads `examples/features/installation-compliance` with the directory
picker (pre-checks passed, 11 files, 35 KiB), lands on revision 1 (source viewer, manifest), opens
the preview (default fixture from the contract, slot context from `tests/acceptance.json`),
ticks a checkbox and saves: the simulated-calls log showed the `inspections/job-1` write and the
`jobs.recordInspection` input, and **no network request** was made during the save; the fixture
check round trip flashed its result; "Start build" queued a build. The feature, installations,
environment status (1 change awaiting publication: no worker or signer ran), guide and audit pages
rendered; a viewer saw no Register or Activate controls. No page errors. Not exercised in the
browser: approval and installs (no build worker and no signing keys on this stack; the Rust tests
cover them with the test signer).

## Framework gaps and adapters

| ID  | Gap (laravel-rust 0.1.4)                                                                                                                                        | What we did                                                                                                                                                                                                                        |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | `RequestGuard` resolves one `Authenticatable` user type; two of our three credential kinds are not users                                                        | Narrow adapter `src/http/api.rs`: handlers take `Request` and call `api::member` / `api::runtime` / `api::build_worker`, which use `request.bearer_token()`, a hashed lookup and kind/scope checks. The session guard is untouched |
| M2  | No documented way for a handler to stream a request body; `Request` buffers it (default 2 MB)                                                                   | Per-route `LimitBody` (16 MiB blob uploads, 2 MiB bundles) and in-code caps; objects are written to S3 with `put`. Responses (blobs) are also buffered                                                                             |
| M3  | With `QUEUE_CONNECTION=sync`, a job dispatched in a transaction runs at commit and its error surfaces as `AfterCommitError` (500) although the change committed | Deployments use the database queue (as `.env.example` does); `management:*` tasks set it. The test that exercises a failing publish uses the database queue                                                                        |
| M4  | The schema builder has no triggers or multi-column conditional check constraints                                                                                | Raw SQL through `db::query!(tx, …)` inside the migrations (credential kind CHECK, lease CHECK, immutability triggers)                                                                                                              |
| M5  | Test isolation is one uncommitted transaction (Phase 0 G5): concurrent publishes in a test share its connection                                                 | The concurrency test runs three publishes with `tokio::join!` and checks one wins plus the unique backstop; cross-process lock contention is covered by `FOR UPDATE` and the constraint, not by a multi-process test               |
| M6  | `without_overlapping` needs a shared cache; the default in a missing `.env` is `memory`                                                                         | `schedule.use_cache("database")`                                                                                                                                                                                                   |
| M7  | Laravel shares the page head as the Inertia prop `head`; a page prop named `head` fails the response with a 500                                                 | The diff page's compared side is `compared`. Avoid `head` as a page prop name                                                                                                                                                      |
| M8  | Inertia test prop paths cannot address keys that contain dots (`files.feature.json`, `slots.job.details.sidebar`)                                               | Assert those maps with `satisfies`                                                                                                                                                                                                 |
| M9  | `TestResponse` has no public status getter                                                                                                                      | Table-driven authorization tests read `response.error().status()`                                                                                                                                                                  |
| M10 | `inertia::flash` keeps the value in the session until the next request                                                                                          | Secrets shown once (tokens, runtime credentials, temporary passwords) are rendered from the `POST` response itself, with `encrypt_history(true)`, never flashed                                                                    |

## Requests to other packages

- **P3-P:** a Rust `EnvelopeSigner` (file keys) and envelope verification; canonical schemas for
  the source bundle, descriptor, build report, snapshot, index, ack and the build-worker bodies
  (including the report reference and the lease-token header above); the constrained semver
  matcher in `adaptive-protocol` (management carries a copy of the runtime's in
  `support/semver.rs`); whether ids are UUID or ULID.
- **Root:** none beyond the two commits here (`base64` workspace dependency; `management:*` tasks).
- **P3-U (UI) to P3-R/P3-S:** the integration guide shows the runtime's managed-mode flags
  (`--control-plane`, `--credential-env`, `--trust-root`, `--cache-dir`) and
  `ADAPTIVE_CONTROL_PLANE_URL` / `ADAPTIVE_RUNTIME_CREDENTIAL` / `ADAPTIVE_TRUST_ROOT_FILE` as
  _tentative_; adjust `resources/js/pages/environments/Guide.tsx` to the names you ship.
- **P3-U to P3-B:** the preview reads `tests/acceptance.json` UI cases (`slot`, `slotContext`,
  `expect.panel`); a case-level `data` object (resource outputs and records for the preview) would
  let authors pin preview fixtures next to the acceptance tests.
- **P3-U, root:** `vitest.config.ts` lists `apps/management/vitest.config.ts` as a project;
  `mise run bootstrap` writes a random `APP_KEY` into the local `.env` when it has none.

## Gates

- `mise run check`: see the final report of this work package.
- `mise run management:test` on the `adaptive-p3m` stack: 82 tests.
- P3-U, `mise run management:test` on the `adaptive-p3u` stack after merging main (98ea8ed):
  110 tests, all passing (28 new: `ui_access` 6, `ui_pages` 11, `ui_actions` 11). The management
  UI's vitest project: 40 tests. `mise run check`: see the P3-U final report (its only failures
  were timing assertions in `adaptive-runtime` and `@adaptive/server` tests under a shared
  machine load average above 100 on 16 cores; they pass when run alone).
