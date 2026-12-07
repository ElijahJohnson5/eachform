# Phase 3: management registry (P3-M)

**Date:** 2026-12-03 · **Branch:** `wp/p3m-management-registry` · **Spec:** §3, §6, §7, §8, §10,
§11, §15 · **Contracts:** [phase3-shared-contracts.md](../plans/phase3-shared-contracts.md) §2–§9 ·
**ADRs:** 0002, 0008, 0010

The control plane now has the registry's domain and its machine API. An engineer registers a
contract and pushes a draft, the build worker leases and completes the build, a publisher approves
the exact artifact digest (which signs it) and installs it for a mapped tenant, and each
desired-state change publishes a new signed snapshot generation and installation index that
runtimes sync and acknowledge. Every state change is audited.

Signing is real (P3-W): approvals, snapshots and installation indexes are SLH-DSA-SHA2-128s
envelopes from `adaptive_protocol::signature`, made with the online key and verified against the
trust root. Without keys the app fails closed (503 on approval, the snapshot outbox stays pending).
Every request and response body is a canonical protocol document. See
[Signing and protocol documents (P3-W)](#signing-and-protocol-documents-p3-w).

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
caller's scope, 409 state conflict, 413 too large, 422 invalid, 503 signer unavailable. A 404 also
carries `"error": "not_found"` and, when known, `"resource"` (`app`, `environment`, `feature`,
`draft`, `build`, `contract`, `installation`; H7). Lookups resolve the caller's organization first,
so another organization's app is `"resource": "app"` exactly like an app nobody has.

| Method and path                                                       | Credential, scope, role                            | Result                                                                                                                                                                               |
| --------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /me` (H7)                                                        | any credential                                     | `{kind, credential{id,name,prefix,scopes,expiresAt}}`, plus `user`, `organization`, `role` for a user token and `environment` for a runtime; never the token                         |
| `GET /apps/{app}/environments/{env}/installations` (H7)               | user token, any member                             | `{app, environment, generation, installations: [installation-state], warnings}`, desired vs observed; `warnings`: each installation's UI that never shows (below), with its `tenant` |
| `POST /apps/{app}/environments/{env}/installation-checks` (≤ 16 KiB)  | user token, any member                             | `{feature, artifactDigest, grants, warnings}` for body `{feature, artifactDigest, grants}`: the UI installing it so would never show; nothing is stored                              |
| `POST /apps/{app}/environments/{env}/contracts`                       | user token, `contracts:write`, engineer/owner      | 201 `{id, digest}`; 200 for a known digest                                                                                                                                           |
| `POST /apps/{app}/environments/{env}/contracts/{digest}/activate`     | user token, `contracts:write`, publisher/owner     | 204; publishes a generation                                                                                                                                                          |
| `POST /apps/{app}/features/{feature}/drafts` (≤ 2 MiB)                | user token, `drafts:write`, engineer/owner         | 201 `{revision, sourceDigest}`; 200 for identical source                                                                                                                             |
| `POST /apps/{app}/features/{feature}/drafts/{revision}/builds`        | user token, `builds:write`, engineer/owner         | 201 `{buildRunId, state}`; same run for the same draft + contract                                                                                                                    |
| `GET /builds/{id}`                                                    | user token, any member                             | `{id, state, attempts, artifactDigest?, report?}`                                                                                                                                    |
| `POST /builds/{id}/approve`                                           | user token, `releases:approve`, publisher/owner    | signed artifact envelope; idempotent                                                                                                                                                 |
| `PUT /apps/{app}/environments/{env}/installations/{tenant}/{feature}` | user token, `installations:write`, publisher/owner | installation view                                                                                                                                                                    |
| `POST …/installations/{tenant}/{feature}/disable` and `/rollback`     | user token, `installations:write`, publisher/owner | installation view; `{reason}` required                                                                                                                                               |
| `POST /build-worker/lease`                                            | build worker, `build:lease`                        | lease (contracts §9) or 204                                                                                                                                                          |
| `POST /build-worker/builds/{id}/heartbeat`                            | build worker, `build:lease`                        | `{leaseExpiresAt}`; 409 if the lease is lost                                                                                                                                         |
| `PUT /build-worker/builds/{id}/blobs/{digest}` (≤ 32 MiB)             | build worker + `x-adaptive-lease-token` header     | 204                                                                                                                                                                                  |
| `POST /build-worker/builds/{id}/complete`                             | build worker, `build:lease`                        | 204; repeated identical completion 204, contradicting one 409                                                                                                                        |
| `GET /runtime/snapshots/latest`                                       | runtime, `runtime:sync`, own environment           | `{snapshot, index}` + `ETag`; 304 on `If-None-Match`; 404 if none                                                                                                                    |
| `GET /runtime/artifacts/{digest}`                                     | runtime, own environment                           | envelope, only if one of the newest 10 generations installs it                                                                                                                       |
| `GET /runtime/blobs/{digest}`                                         | runtime, own environment                           | bytes of a file/report of such an artifact or such a generation's contract                                                                                                           |
| `POST /runtime/ack`                                                   | runtime, own environment                           | 204; upserts the instance, records observed state per installation; 409 for another usable credential's instance or past 16 live instances (P3X-7)                                   |

Every body in this table is the protocol document of the same name (`build-lease`,
`build-complete-request`, `runtime-ack`, `runtime-sync-response`, …; see below). Management checks
on top of the protocol's:

- **Completion `report`** is a blob reference `{digest, size}` that the worker uploaded first;
  the digest is the SHA-256 of the exact uploaded bytes, which decode as a `build-report` with
  the completion's outcome (the descriptor's `build.report` must name the same reference).
- **Blob uploads** carry the lease token in `x-adaptive-lease-token` (the body is the blob).
- **Descriptor checks:** closed object; `app`, `feature`, `source.digest`, `contract.digest` and
  `build.buildRunId` equal the leased run; `build.report` equals the completion's report;
  `manifest` is `files["manifest.json"]`; every file was uploaded under this build with that digest
  and size; paths are relative, ≤ 4 deep, `.json`/`.wasm`; the manifest passes the protocol's
  `feature-manifest` checks, its id/version match, and every file it references is in `files`
  with the same digest. A JSON file's digest here is the digest of the uploaded bytes.
- **Ids** are lower-case UUIDv7 strings (build run ids, environment ids).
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
| `services::signer`             | `OnlineSigner { sign, key_id, not_before, not_after, expires_soon }`, `resolve`, `PayloadType`        |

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
   `snapshots-reissue`, `snapshots-deliver` (outbox sweep) and `builds-expire-leases`, and
   hourly `artifacts-resign` (H7). The same logic runs as console commands `snapshots:reissue`,
   `snapshots:deliver`, `builds:expire-leases` and `artifacts:resign`. Run the scheduler with `schedule:work` locally (or `schedule:run`
   from cron every minute) next to `queue:work`: `mise run management:work` does both.

## Signing and protocol documents (P3-W)

**Branch:** `wp/p3w-wire-signing` · **ADRs:** 0008, 0010 · **Protocol:** `crates/protocol`
(`signature`, `decode`, `semver`, `utc`).

### The online signer

`services::signer::OnlineSigner` wraps `adaptive_protocol::signature::EnvelopeSigner` (SLH-DSA-SHA2-128s,
payload type as the FIPS 205 context) together with the trust root it must chain to. It is a
container singleton built from three settings, all paths to files written by `adaptive-keytool`:

| Variable                     | File                                                           |
| ---------------------------- | -------------------------------------------------------------- |
| `ADAPTIVE_SIGNING_KEY_FILE`  | the online key (secret; never logged, errors are redacted)     |
| `ADAPTIVE_SIGNING_CERT_FILE` | the online key's certificate, signed by a root key             |
| `ADAPTIVE_TRUST_ROOT_FILE`   | the trust root runtimes use (the certificate must chain to it) |

- **None set:** the app boots, and anything that signs fails closed with 503 "Signing keys are not
  configured" (approval returns 503; the snapshot outbox stays pending and retries).
- **Some but not all set, or files that do not load or do not chain:** the app does not boot (the
  `booted` hook resolves the signer). A message names the file and the reason; a key file's
  schema errors are replaced by "invalid", since they could quote key material.
- **Startup check:** `EnvelopeSigner::check(&trust, now)` runs at boot. An expired or
  not-yet-valid certificate is logged as an error but does not stop the app, so reads, the UI and
  runtimes' syncs of already published generations keep working while the key is renewed.
  `sign()` checks again at the time of every signature and returns 503 outside the validity window.
- **Expiry:** the boot log names `key_id`, `not_after` and the number of trusted roots. Within 14
  days of `notAfter` (`EXPIRY_WARNING_SECONDS`) every signature also logs a warning. The approval
  page (P3-U) shows the certificate's `notAfter` from the envelope.
- **Lease clamp.** A snapshot's `notAfter` is `min(issuedAt + lease, certificate notAfter)`; a
  clamp logs a warning. A runtime rejects an envelope whose certificate has expired, so a longer
  snapshot lease would be meaningless. We clamp rather than refuse: refusing would block the
  generations that matter most near expiry (disables, rollbacks), while a shortened lease is still
  valid and brings the next reissue (at half the lease) sooner. Once the certificate has expired,
  signing returns 503 and runtimes keep the last generation until its own `notAfter` (ADR-0008).
  `issuedAt`/`notAfter` are whole UTC seconds.
- **Rotation and re-signing (H7).** Certificates last at most 400 days (ADR-0010). After the
  online key or certificate changes, `artifacts:resign` (hourly, or run it right after a
  rotation) signs every approved artifact that an installation names (current or previous) or
  a retained generation contains again under the new certificate. The approval envelope stays
  on the artifact; each re-signature is an append-only `artifact_signatures` row (audited
  `artifact.resigned`), and `GET /runtime/artifacts/{digest}` serves the newest. Rotate at least
  14 days before `notAfter`: runtimes fetch an envelope again within 14 days of its certificate's
  end (ADR-0008, "Artifact envelopes outlive certificates").

`mise run management:serve` and `management:work` depend on `keys:dev` and default the three
variables to `target/dev-keys/{online.key,online.cert,trust-root}.json` unless they are set. Tests
use real keys from fixed seeds (`testing::{trust_root, signer, default_signer}`); `TestSigner` is gone.

### What is signed and verified

| Document                | Signed when                                  | Verified in tests                                                       |
| ----------------------- | -------------------------------------------- | ----------------------------------------------------------------------- |
| `artifact-descriptor`   | approval (once; repeat returns it)           | `verify_envelope` on every approval response                            |
| `installation-snapshot` | every published generation                   | `verify_envelope` on every stored generation (`verify_all_generations`) |
| `installation-index`    | with its snapshot (`installation_index_for`) | same, plus the index's snapshot object digest                           |
| `runtime-sync-response` | (the pair above)                             | `verify_sync_response` on `GET /runtime/snapshots/latest`               |

`tests/signing.rs` covers key files under the right and a foreign root, expiring and expired
certificates, partial configuration (503), the lease clamp with a short certificate, its reissue,
and 503 after expiry. `tests/protocol_documents.rs` decodes every response with
`adaptive_protocol::decode` and sends malformed request documents.

### Canonical protocol documents

Management decodes every body with `adaptive_protocol::decode` (limits, I-JSON parse, schema,
semantic checks) through `support::json::document`, then applies its own rules: source bundle
(at most 64 files, `.json`/`.ts`/`.md`, feature slug matches the route), descriptor, build report,
lease/heartbeat/complete, ack, contract registration and the user API bodies. Responses are
typed protocol values (`BuildLease`, `BuildHeartbeatResponse`, `BuildCreated`, `DraftCreated`,
`RuntimeSyncResponse`, `SignedEnvelope`, …). Visible changes:

- A body over the route's cap or the document's limit is 413; a file over the source bundle's
  per-file limit is now 422 (it is a semantic error of the document, not a body size).
- Malformed build-lease tokens and ids are 422 before any lookup.
- `PUT …/installations/{tenant}/{feature}` requires `collections` (the canonical
  `installation-request`; may be empty).
- Environment ids are lower-case UUIDv7; the semver range matcher is `adaptive_protocol::semver`
  (`support/semver.rs` is gone).

**Blob cap.** One uploaded blob is at most 32 MiB (`support::blobs::MAX_BLOB_BYTES`, which is
`adaptive_protocol::MAX_BLOB_BYTES`, the schemas' `blobRef.size` maximum and the runtime's
per-module limit), and one build's uploads at most 64 MiB. The build
worker uses the same caps (it used 32 MiB, management 16 MiB).

**UI that never shows** (`actions::unreachable_ui`, DF-1). The runtime withholds a slot panel
(a region layout and a menu arrangement are slots too) unless the installation's grants hold every
permission of its slot, and a page with its navigation entry unless they hold every permission of
its page surface (`crates/runtime` `api/handlers/slots.rs` `panel_for`, `pages.rs`
`page_admitted`). Management predicts that from the same inputs (the artifact's manifest, the
active contract, the grants) and says it as warnings, never refusals: `{code: "unreachable_ui",
feature, kind (slot|region|menu|page), id, label, surface?, navigation, missing: [{permission,
cause: not_requested|not_granted}], message, remedy}`. They come from `installation-checks`
(before installing; `eachform ship`), the `warnings` of `GET …/installations` (`eachform doctor`,
EF0165), each tenant's status on the Console's feature page, and a publication's review facts
(`review.unreachable`, with the requested permissions as the grants). The `installation-state`
document is unchanged.

### Smoke (2026-12-03, `adaptive-p3w` stack)

Own stack (Postgres 54510, S3 8510, `MANAGEMENT_PORT=8511`), recreated empty after a host crash
(`mise run infra:reset`, then `infra:up`). Tokens were written to a 0600 file and never printed.
The draft is the example feature packed as a `source-bundle` (`feature.json`, `storage.json`,
`README.md`, `ui/inspection-panel.json`, `hooks/before-complete.ts`, `tests/acceptance.json`), as
`adaptive feature push` would send it.

```sh
mise run keys:dev                    # dev-online certified by dev-root, 2026-12-03T20:11:23Z – 2027-03-03T20:11:23Z
mise run management:seed             # 9 migrations; environment 01a23d88-903c-74d3-9804-4e2c980fed4f
mise run management:serve            # log: signing with the online key key_id="dev-online" not_after=2027-03-03T20:11:23Z roots=1
mise run management:work             # same log line, then the scheduler and queue worker
API=http://127.0.0.1:8511/api/v1; APPENV=$API/apps/fieldservice/environments/development
curl -X POST $APPENV/contracts -H "authorization: Bearer $ENGINEER" --data-binary @contract.json
curl -X POST $APPENV/contracts/$CONTRACT/activate -H "authorization: Bearer $PUBLISHER"
curl -X POST $API/apps/fieldservice/features/installation-compliance/drafts -H "authorization: Bearer $ENGINEER" --data-binary @source.json
curl -X POST $API/apps/fieldservice/features/installation-compliance/drafts/1/builds -H "authorization: Bearer $ENGINEER" --data '{"environment":"development"}'
mise run build-worker:image          # sha256:c1e26a3d2b61cbf26e2a85960e000f92a0668a258b879ab1682bf5e3e1b894fe
target/debug/adaptive-build-worker run --control-plane http://127.0.0.1:8511 --credential-file worker-credential --worker-id p3w-worker-1
curl $API/builds/$RUN -H "authorization: Bearer $ENGINEER"
curl -X POST $API/builds/$RUN/approve -H "authorization: Bearer $PUBLISHER" --data "{\"artifactDigest\":\"$ARTIFACT\"}" > artifact.envelope.json
curl -X PUT $APPENV/installations/tenant-a/installation-compliance -H "authorization: Bearer $PUBLISHER" \
  --data "{\"artifactDigest\":\"$ARTIFACT\",\"grants\":[\"jobs.read\",\"inspections.write\"],\"collections\":[\"inspections\"]}"
curl -D headers $API/runtime/snapshots/latest -H "authorization: Bearer $RUNTIME" > latest.json
adaptive-keytool verify --trust target/dev-keys/trust-root.json --type {artifact,snapshot,index} <envelope>.json
```

The contract is the reference app's with `appId` `fieldservice`: management requires the
application's slug there, and `app_fieldservice` cannot be one (P3-B did the same).

| Step                      | Result                                                                                                                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Register contract         | 201 `sha256:b6dbaf694de49c1a66ab83defff997a69099918263217f5e34c27f5e7ac6eca3`                                                                                                     |
| Activate                  | 204 (publishes generation 1)                                                                                                                                                      |
| Push draft                | 201 revision 1, `sourceDigest` `sha256:9c4dd07c97f41709feaed345b15267af641ceaaac0ff790cbba5caabcdb5e4cd`                                                                          |
| Queue build               | 201 `01a23d88-d45b-78e7-b9b2-2c4c30e66db2` queued                                                                                                                                 |
| Worker                    | leased at 20:12:00 (attempt 1), `Completed(Succeeded)` at 20:12:18                                                                                                                |
| Build status              | succeeded, 1 attempt; validate 26 ms, compile 16 943 ms, test 27 ms; 8 tests; reproducible                                                                                        |
| Artifact                  | `sha256:9d359806858a8ed02b7e47b83a2b2fe04a972513ca03cd556688809be8b2063d`                                                                                                         |
| Approve (exact digest)    | 200, signed `adaptive/artifact` envelope                                                                                                                                          |
| Install for `tenant-a`    | 200, version 1.1.0, grants `inspections.write`, `jobs.read`, collections `inspections`                                                                                            |
| `GET snapshots/latest`    | 200, `ETag` `sha256:cd7a8c61…50f7` (the snapshot envelope digest); generation 2, issuedAt 2026-12-03T20:12:24Z, notAfter +24 h; index `{tenant-a: {hooks: [job.beforeComplete]}}` |
| Same with `If-None-Match` | 304                                                                                                                                                                               |
| `POST runtime/ack`        | 204 (`activeGeneration` 2); the installation's observed generation became 2. A body off the `runtime-ack` schema was 422 first                                                    |

`adaptive-keytool verify --trust target/dev-keys/trust-root.json`, each signed by `dev-online`
(root `dev-root`):

| Type                             | Object digest                                                             | Envelope digest                                                           |
| -------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `adaptive/artifact`              | `sha256:9d359806858a8ed02b7e47b83a2b2fe04a972513ca03cd556688809be8b2063d` | `sha256:a5cb9d71d90974d7e837aa5c3df186a415bc10b20bfe6f133c978362257ef3ef` |
| `adaptive/installation-snapshot` | `sha256:c814256ef01c0e49c3f1be22450143da49d9b00c5b5782800b00d2435148a997` | `sha256:cd7a8c61217271cf19f169a1dea2d8d9d49f906df7319b1f27fbce1b0f9450f7` |
| `adaptive/installation-index`    | `sha256:94efd6790c91382c2d730663474395f26b4b63bd622b1a08b4d0681b4e9547dc` | `sha256:a9ce0b76a7b4960b9595ba2719b47b1efc67dee0002a3820fc0794a194b8a3f1` |

The whole `latest.json` body, checked with `adaptive_protocol::signature::verify_sync_response`
against the same trust root (a throwaway binary; the keytool verifies single envelopes only):
`ok; generation 2 snapshot sha256:c814256e…a997 index sha256:94efd679…47dc key dev-online root dev-root`.
The index's `snapshot` member is the snapshot's object digest.

## Local use

```sh
mise run infra:up
mise run management:seed     # migrates, then prints ADAPTIVE_{ENGINEER,PUBLISHER,RUNTIME,BUILD_WORKER}_TOKEN once
mise run management:serve    # MANAGEMENT_PORT (default 8000); runs keys:dev first
mise run management:work     # queue worker + scheduler; runs keys:dev first
```

Both tasks sign with the dev keys in `target/dev-keys/` unless `ADAPTIVE_SIGNING_KEY_FILE`,
`ADAPTIVE_SIGNING_CERT_FILE` and `ADAPTIVE_TRUST_ROOT_FILE` are set.

`adaptive:seed-dev [--lease-seconds N]` is idempotent: organization `acme`, users
`{owner,engineer,publisher,viewer}@acme.test` (password `password`), app `fieldservice`, test
environment `development` (default 24 h lease; test environments accept ≥ 60 s), tenants
`tenant-a`/`tenant-b`. Each run revokes the tokens it minted before and prints new ones. It refuses
to run with `APP_ENV=production`.

P3-M smoke run against a real server and the database queue (2026-12-03, before signing keys existed): contract 201,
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
| Members and roles (invite, change role, remove; last owner kept)                                                                                                                            | `members/Index`            | owners                                       |

Deferred: contract diff and compatibility (Phase 4: a placeholder on the contracts page),
build-worker credentials in the UI (platform-wide, so console only: an organization owner must not
mint a credential that leases every organization's builds; see `build-worker:*` below), and a
mobile navigation drawer (below `md` only the organization switcher shows in the header).

**Invitations (H7, security review P3X-1).** Owners no longer create accounts. Inviting an email
with a role (`actions::invitations`) stores a single-use invitation (only the SHA-256 of its
44-character token), valid 7 days, emails its link through the configured mailer (`log` in
development) and answers the same whether or not an account has the email. The link
(`/invitations/{token}`) offers both ways to accept, without saying which applies: signed in as
the invited email's account (`POST …/acceptance`; another account is 403), or, as a guest,
creating that account with the invitee's own name and password (`POST …/account`; at least 12
characters; refused when the account exists). The membership is created only then. Invitations,
acceptances, revocations and the memberships they create are audited. Owners see pending
invitations on the members page and can revoke them; inviting the same email again replaces the
pending one. `ADAPTIVE_SHOW_INVITE_LINKS=true` (not `APP_ENV`) also shows the link to the
inviting owner, for development without a mailer: that owner can then create the account
themselves, but another organization's invitation still reaches only its own link. Residual: the
link page's "account exists" refusal tells a guest holding the link that the email has an
account.

### Authorization

Handlers resolve the organization from the path slug through `Member::of` (`src/http/web.rs`):
a non-member gets 404 whether or not the organization exists. Each handler then calls a domain
service, which authorizes by role (`Member::authorize`); the abilities sent with every page
(`org.can`) only decide which controls show. Refusals of the input (409, 413, 422, and 503 while
signing is not configured) become form errors on a field (`web::on_field`); 403 and 404 render the
error page. Membership changes are owner-only in `actions::members` (not an `Ability`, to leave
P3-M's role table alone). Mutating routes are in the `web` group, so `PreventRequestForgery`
applies (Inertia sends `X-XSRF-TOKEN`).

**Sign-in hardening (H7, P3X-3).** Failed `POST /login` attempts are throttled, known and
unknown emails alike (429): 5 a minute per email and client address, 30 an hour per email from
anywhere (distributed guessing) and 100 an hour per address for any email (spraying). A success
clears the first two. **Follow-up, not done:** multi-factor authentication for owners and
publishers, who approve (sign) artifacts and change installations; a stolen password is still
enough for those roles. Laravel Rust 0.1.4 has no MFA support, so it needs our own second
factor. TOTP (HMAC) fits ADR-0010; WebAuthn passkeys are ECDSA and would need an ADR exception.

Secrets are shown once: issuing a token, a runtime credential or a development invitation link renders the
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
| M2  | No documented way for a handler to stream a request body; `Request` buffers it (default 2 MB)                                                                   | Per-route `LimitBody` (32 MiB blob uploads, 2 MiB bundles) and in-code caps; objects are written to S3 with `put`. Responses (blobs) are also buffered                                                                             |
| M3  | With `QUEUE_CONNECTION=sync`, a job dispatched in a transaction runs at commit and its error surfaces as `AfterCommitError` (500) although the change committed | Deployments use the database queue (as `.env.example` does); `management:*` tasks set it. The test that exercises a failing publish uses the database queue                                                                        |
| M4  | The schema builder has no triggers or multi-column conditional check constraints                                                                                | Raw SQL through `db::query!(tx, …)` inside the migrations (credential kind CHECK, lease CHECK, immutability triggers)                                                                                                              |
| M5  | Test isolation is one uncommitted transaction (Phase 0 G5): concurrent publishes in a test share its connection                                                 | The concurrency test runs three publishes with `tokio::join!` and checks one wins plus the unique backstop; cross-process lock contention is covered by `FOR UPDATE` and the constraint, not by a multi-process test               |
| M6  | `without_overlapping` needs a shared cache; the default in a missing `.env` is `memory`                                                                         | `schedule.use_cache("database")`                                                                                                                                                                                                   |
| M7  | Laravel shares the page head as the Inertia prop `head`; a page prop named `head` fails the response with a 500                                                 | The diff page's compared side is `compared`. Avoid `head` as a page prop name                                                                                                                                                      |
| M8  | Inertia test prop paths cannot address keys that contain dots (`files.feature.json`, `slots.job.details.sidebar`)                                               | Assert those maps with `satisfies`                                                                                                                                                                                                 |
| M9  | `TestResponse` has no public status getter                                                                                                                      | Table-driven authorization tests read `response.error().status()`                                                                                                                                                                  |
| M10 | `inertia::flash` keeps the value in the session until the next request                                                                                          | Secrets shown once (tokens, runtime credentials, development invitation links) are rendered from the `POST` response itself, with `encrypt_history(true)`, never flashed                                                           |

DF-9 (the Console customized from its own Studio, `docs/dogfood/report.md`, 2026-12-07) found
no new gap: the break-glass is a restart with another `EACHFORM_CONSOLE_FEATURES`, and the
Console's pages, relay, guard hook and storage pool ran unchanged under the e2e.

## Requests to other packages

- **P3-P (done, used by P3-W):** the Rust `EnvelopeSigner`, envelope and sync verification,
  canonical schemas for every body and the semver matcher.
- **Protocol (P3-W requests):**
  - Done in H7: `adaptive_protocol::MAX_BLOB_BYTES` (32 MiB) is the schemas' `blobRef.size`
    and descriptor file-size maximum, and management, the worker and the runtime all use it.
  - README §snapshot says `notAfter` (= `issuedAt` + lease). Management clamps it to the signing
    certificate's `notAfter`, so it should read "≤ `issuedAt` + lease, and ≤ the signing
    certificate's `notAfter`".
  - `adaptive-keytool verify` checks single envelopes. A `verify --type sync-response` (calling
    `verify_sync_response`) would make the end-to-end smoke a one-liner.
- **Reference app:** management requires a contract's `appId` to equal the application's slug, and
  slugs are lower-case letters, digits and dashes, so the reference contract's `app_fieldservice`
  can never register (422). Rename it to `fieldservice` (what the smoke registers), or say which
  side should change.
- **Root:** none beyond the two commits here (`base64` workspace dependency; `management:*` tasks).
  P3-W: `management:serve`/`management:work` depend on `keys:dev` and default the signing files.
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
- P3-W, `adaptive-p3w` stack, after merging main (9001d66, P3-U): `mise run management:test`
  116 tests, all passing (new: `signing` 5, `protocol_documents` 2). `mise run build-worker:test`
  40 tests, all passing (Docker image `sha256:c1e26a3d…94fe`). `mise run check` passes:
  `rust:test` 306 passed, 1 skipped; `rust:test-protocol-features` 65 passed; `ts:test` 2769
  passed, 107 skipped.
