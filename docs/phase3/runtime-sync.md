# Phase 3: runtime managed mode (P3-R)

**Branch:** `wp/p3r-runtime-sync` · **ADRs:** 0003, 0006, 0008, 0010 · **Code:** `crates/runtime`
(`managed/`, `killswitch.rs`, `clock.rs`, `api/`) · **Operator docs:** `infra/runtime/README.md`
("Managed mode", "Kill switch").

The runtime sidecar can now run in **managed mode**: it pulls signed installation snapshots from
the control plane, verifies them and everything they reference, and serves them through the same
private API and the same verification pipeline as local mode (`verify_feature_bundle`,
`Installations::assemble`). Local mode (`serve --config`) is unchanged.

## CLI

```text
adaptive-runtime serve --control-plane <url> --environment-id <uuid> --credential-file <path>
                       --trust-root <path> --cache-dir <dir> [--policy-file <path>]
                       [--poll-interval <s>] [--ca-file <pem>] [--allow-plain-http]
                       [--listen <addr:port>]
adaptive-runtime serve [--config <adaptive.local.json>] [--policy-file <path>] [--listen <addr:port>]
```

| Flag                 | Variable                           | Default / rule                                         |
| -------------------- | ---------------------------------- | ------------------------------------------------------ |
| `--control-plane`    | `ADAPTIVE_CONTROL_PLANE_URL`       | required for managed mode; excludes `--config`         |
| `--environment-id`   | `ADAPTIVE_ENVIRONMENT_ID`          | required; lower-case UUIDv7                            |
| `--credential-file`  | `ADAPTIVE_RUNTIME_CREDENTIAL_FILE` | required; one printable token, ≤ 4 KiB, trimmed        |
| `--trust-root`       | `ADAPTIVE_TRUST_ROOT`              | required; `trust-root` document                        |
| `--cache-dir`        | `ADAPTIVE_RUNTIME_CACHE_DIR`       | required; created 0700                                 |
| `--policy-file`      | `ADAPTIVE_POLICY_FILE`             | none (no kill switch); both modes                      |
| `--poll-interval`    | `ADAPTIVE_POLL_INTERVAL`           | 30 s, 1–3600, jittered ±10 %                           |
| `--ca-file`          | `ADAPTIVE_CONTROL_PLANE_CA_FILE`   | system roots                                           |
| `--allow-plain-http` | `ADAPTIVE_ALLOW_PLAIN_HTTP=1`      | off; `http://` is always allowed to loopback addresses |

Fixed: request timeout 30 s, blob download 300 s, heartbeat ack every 300 s, backoff 1 s doubling
to 300 s (×[0.5, 1) jitter), blob cap 32 MiB (`adaptive_protocol::MAX_BLOB_BYTES`).

## Sync and acceptance

`managed::Syncer::sync_once` (serialized by a mutex):

1. `GET /api/v1/runtime/snapshots/latest` with `Authorization: Bearer`, `If-None-Match: <active
   envelope digest>`, a fresh `x-trace-id` and a user agent. 304 → `NotModified`; 404 →
   `NoSnapshot`; transport errors and any other status (a revoked credential's 401 included, logged
   with the status) → `Unreachable` (backoff, nothing changes).
2. **Verify the candidate** (`accept::verify_candidate`) at the clock's `now`:
   `verify_sync_response` (both envelopes chain to the trust root, certificates valid at `now`,
   purpose `snapshot`/`index`, signatures), then the environment id, the protocol, `notAfter > now`
   and the index's snapshot digest.
3. **Generation rules** against the active generation and the persisted highest-ever-activated
   marker: lower → `replay`; equal with the same snapshot digest → `NoOp`; equal with another digest
   → `generation_conflict`. (Equal to the highest marker with the same digest is allowed, so the
   highest generation can be re-activated after a restore fell back to the previous one.)
4. **Fetch** (`accept::fetch`): the contract blob, every artifact envelope
   (`GET /api/v1/runtime/artifacts/{digest}`, verified with purpose `artifact`, its object digest
   equal to the referenced one and its app equal to the snapshot's) and every file blob
   (`GET /api/v1/runtime/blobs/{digest}`, hashed and size-checked while bounded). Cached objects
   are re-verified before reuse.
5. **Build** (`accept::build`, on a blocking thread): write the verified bytes into
   `staging/<G>/`, verify the contract and every bundle with `verify_feature_bundle`, check each
   installation's feature and version against its descriptor, and `Installations::assemble`.
6. **Activate**: persist the sync response, swap the runtime's state pointer (requests in flight
   keep the generation they took), update `state.json` (active, previous, highest), GC.

Any refusal leaves the active generation untouched and becomes `lastError` in the next ack.

### Refusal codes

| Stage             | Codes                                                                                                                                                                                                                                                                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Signatures        | `adaptive_protocol::signature::SignatureError::code()`: `invalid_envelope`, `wrong_payload_type`, `unknown_root`, `alg_mismatch`, `certificate_signature_invalid`, `invalid_certificate`, `issuer_mismatch`, `certificate_not_yet_valid`, `certificate_expired`, `wrong_purpose`, `key_mismatch`, `signature_invalid`, `invalid_payload` |
| Snapshot          | `wrong_environment`, `protocol_unsupported`, `snapshot_expired`, `index_mismatch`, `invalid_snapshot`, `replay`, `generation_conflict`                                                                                                                                                                                                   |
| Downloads         | `artifact_not_found`, `blob_not_found`, `artifact_digest_mismatch`, `artifact_app_mismatch`, `blob_mismatch`, `download_failed`, `control_plane_error`                                                                                                                                                                                   |
| Build             | `contract_mismatch`, `contract_invalid`, `bundle_invalid`, `installation_invalid`, `build_failed`                                                                                                                                                                                                                                        |
| Cache             | `cache_failed` (writing), `cache_invalid` (restore)                                                                                                                                                                                                                                                                                      |
| Kill switch (ack) | `kill_switch_invalid`, `kill_switch_override_required`                                                                                                                                                                                                                                                                                   |

Messages are sanitized (control characters dropped) and truncated to 480 characters.

## State machine

| Mode    | State   | Entered when                                                      | Guards                                  | Slots     | Health    | Ack       |
| ------- | ------- | ----------------------------------------------------------------- | --------------------------------------- | --------- | --------- | --------- |
| local   | active  | config loaded                                                     | evaluated                               | panels    | `active`  | —         |
| local   | unknown | a SIGHUP reload failed or timed out                               | 503                                     | 503       | `unknown` | —         |
| managed | unknown | start with nothing valid cached                                   | `unavailable` `state_unknown`           | no panels | `unknown` | `unknown` |
| managed | active  | a generation activated or restored, `now < notAfter`              | evaluated                               | panels    | `active`  | `active`  |
| managed | expired | `now >= notAfter` of the active generation (also after a restore) | `unavailable` `snapshot_expired` + gen. | no panels | `expired` | `expired` |
| managed | error   | the last sync, activation or restore failed                       | as the serving state                    | as served | as served | `error`   |

Transitions: `unknown → active` (activation); `active → active` (higher generation);
`active → expired` (clock); `expired → active` (a new snapshot within its lease); any → `error`
in the ack until an activation succeeds (`expired` outranks `error`). Nothing returns to
`unknown` once a generation is active, except a restart with an unusable cache. The kill switch
applies on top of every state that evaluates.

## Persistence

```text
<cache-dir>/                      0700, owned by the runtime's user (refused otherwise)
  instance-id                     rt-<32 hex>, stable across restarts
  state.json                      {"active": G, "previous": P, "highest": {"generation", "snapshot"}}
  generations/<G>/sync.json       runtime-sync-response bytes as received
  artifacts/<hex>.json            artifact envelopes by artifact digest
  blobs/<hex>                     contract and artifact files by sha256 of their bytes
  staging/<G>/<artifact hex>/…    build area; wiped at start
```

Writes are atomic (tmp, fsync, rename, directory fsync). On start the syncer restores the active
generation, re-verifying signatures, digests, environment and the whole build exactly as a new
sync would (but accepting an ended lease, which then serves as `expired`). If that fails it tries
the previous generation and records `cache_invalid`/`blob_mismatch` etc. as `lastError` for the
failed one. GC after each activation keeps the active and previous generations and the artifacts
and blobs they reference.

## Kill switch

See `infra/runtime/README.md` ("Kill switch"). Decisions: missing or invalid at start denies
everything (fail closed; a tenant without features gets `unavailable` `not_verified`, since a
`denied` outcome must name a feature); invalid later keeps the previous policy; the file is
polled every 2 s (no inotify dependency), and managed mode acks whenever the policy or its error
changes. The ack's `killSwitch` carries the policy's digest and
entry count.

## Decisions

- **Clock.** Lease and certificate checks use an injected `Clock` (`SystemClock` in the binary,
  `ManualClock` in tests). Request HMAC freshness keeps the system clock.
- **Expired restore.** A cached generation whose lease ended restores as `expired`, never as
  `unknown`, so the index stays available and health tells the operator why guards fail.
- **`If-None-Match`** carries the active generation's envelope digest only; after a refusal the
  next poll downloads the latest again (and refuses it again without re-downloading cached
  objects).
- **`lastError`** is sticky until an activation succeeds, so a heartbeat still reports a
  rejected generation.
- **Acks** are spawned with three tries and backoff; serving never waits on them. Besides
  activation attempts and the 5-minute heartbeat, the poll loop acks when the ack `state`
  changes and on the first answered poll after an outage (P3-E: without it, a lease that ended
  or a kill switch set while the control plane was down stayed invisible there for up to the
  heartbeat; `managed_lifecycle::the_poll_loop_acks_a_state_change_and_again_after_an_outage`).
- **TLS** is rustls + aws-lc-rs, TLS 1.3, X25519MLKEM768 only (ADR-0010); plain HTTP only to
  loopback unless `--allow-plain-http`.

## ADR-0008 verification

The table in `docs/adr/0008-versioning-revocation-offline-policy.md` ("Verification") maps each
claim to its test in `crates/runtime/tests/{managed_sync,managed_lifecycle,kill_switch}.rs`. The
tests run a fake control plane (raw TCP) that signs with real SLH-DSA keys
(`adaptive_protocol::signature`), and drive time with `ManualClock`; no test sleeps to assert.

## Requests to other packages

- **Protocol (done here, `fix(protocol)`):** the kill-switch reason code is `kill_switch`; the
  drafts' `killSwitch` cannot match the `reasonCode` pattern. Also listed
  `GET /v1/installation-index` in the runtime API table.
- **Protocol (done in H7):** "deny everything" cannot be expressed as `denied` for a tenant
  without installed features (a denial reason must name a feature), so the runtime answers
  `unavailable` with the dedicated kind `kill_switch` (was `not_verified`). The SDK fails closed
  on it and logs why.
- **Protocol / management (done in H7):** artifact envelopes are verified at `now`, on sync and
  on restart. An artifact approved under an online certificate that has since expired could no
  longer be installed or restored. Management now re-signs installed and retained artifacts
  under each new certificate (`artifacts:resign`, hourly); the runtime fetches a cached envelope
  again when it no longer verifies or its certificate ends within 14 days, and keeps the one
  that ends later (ADR-0008, "Artifact envelopes outlive certificates").
- **Management UI:** the integration guide (`environments/Guide.tsx`) now shows the shipped
  flags, but the environment id is not in its props, so it shows a placeholder.

## Smoke against real management (2026-12-03, `adaptive-p3r` stack)

Own stack: `COMPOSE_PROJECT_NAME=adaptive-p3r`, Postgres 54520, S3 8520, `MANAGEMENT_PORT=8521`,
runtime on 127.0.0.1:7310 with a fresh `ADAPTIVE_RUNTIME_KEYS`. Branch at `ed06f06` plus main
`974f3dd` (P3-W signing). Tokens went to 0600 files and were never printed. The contract is the
reference app's with `appId` `fieldservice` (management requires the slug; same as P3-W); the
draft is the example feature packed as a `source-bundle` (`feature.json`, `storage.json`,
`README.md`, `ui/inspection-panel.json`, `hooks/before-complete.ts`, `tests/acceptance.json`).
Signed runtime calls came from a small stdlib Python client that signs per "Signed requests" and
checks every response MAC.

```sh
mise run infra:up && mise run keys:dev      # dev-online by dev-root, 2026-12-03T20:27:16Z – 2027-03-03T20:27:16Z
mise run management:seed                    # environment 01a23d98-34cd-7035-b7a0-ef7e72af3eb6, 86400 s lease
mise run management:serve & mise run management:work &
target/debug/adaptive-runtime serve --control-plane http://127.0.0.1:8521 \
  --environment-id 01a23d98-34cd-7035-b7a0-ef7e72af3eb6 --credential-file runtime-credential \
  --trust-root target/dev-keys/trust-root.json --cache-dir cache --policy-file adaptive.policy.json \
  --poll-interval 5                         # ADAPTIVE_RUNTIME_LISTEN=127.0.0.1:7310
# contract → activate → draft → build (adaptive-build-worker run, image adaptive-build-worker:dev
# sha256:c1e26a3d…, P3-W's) → approve → PUT installation tenant-a (commands as in management.md, P3-W)
```

| Step                                   | Result                                                                                                                                                                                                                                                             |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cold start, nothing published          | `latest` 404; health `mode: managed, state: unknown`; ack 204 (`unknown`)                                                                                                                                                                                          |
| Contract registered and activated      | 201 `sha256:b6dbaf69…eca3`, 204; runtime activated generation 1 (`sha256:74625a6e…9ae9`, contract blob fetched), ack 204                                                                                                                                           |
| Draft, build, approve, install         | revision 1; build `01a23d99-5241-…` succeeded in 1 attempt; artifact `sha256:4a6a8a4e…3938`; approve 200; install 200                                                                                                                                              |
| Generation 2                           | runtime fetched `artifacts/{digest}` and 5 blobs, verified, built and activated generation 2 (`sha256:b610d767…fb72`) previous 1; ack 204; then 304s on `If-None-Match`                                                                                            |
| Signed guard calls (generation 2)      | tenant-a commercial 600000¢ → `denied` `compliance.photos_missing`; tenant-a standard → `allowed`; tenant-b (no install) → `allowed`; all MACs ok                                                                                                                  |
| `resolve-slot` tenant-a                | 200, panel `inspection-panel` (4031 bytes), MAC ok                                                                                                                                                                                                                 |
| `GET /v1/installation-index`           | 200, MAC ok; `adaptive-keytool verify --type index`: valid, object `sha256:1eeabbde…1606`, signed by dev-online (root dev-root)                                                                                                                                    |
| Kill switch deny (tenant-a)            | within 2 s: `denied` `kill_switch` "p3r smoke"; ack 204                                                                                                                                                                                                            |
| Kill switch file turned invalid        | previous policy kept (still denied). **Found:** no ack until the heartbeat. Fixed (`fix(runtime): ack a kill-switch file that turns invalid at once`); rerun after the fix: ack at once, management stored `lastError` `kill_switch_invalid` and the policy digest |
| Management down (connections time out) | guards keep evaluating on generation 2; sync logs `control plane unreachable … transport: timed out` (30 s) and backs off                                                                                                                                          |
| Restart while management is down       | restored and re-verified generation 2 from the cache in 2.5 s (`fallback=false`); guards served; same instance id `rt-37627c95…`                                                                                                                                   |
| Management back                        | 304s; ack 204. `runtime_instances`: state active, generations 2/1, `lastError`, `killSwitch` as sent                                                                                                                                                               |
| Management disable (tenant-a)          | generation 3 activated (previous 2): guard `allowed`, slot without panels; GC removed generation 1                                                                                                                                                                 |
| Reseed with a 60 s lease, re-enable    | runtime restarted with the new credential, restored 3, activated generation 4, `notAfter` 20:37:09Z                                                                                                                                                                |
| Management down past `notAfter`        | at 20:37:09 exactly: health `expired`; guard `unavailable` `snapshot_expired` (generation 4); slot no panels; index still served                                                                                                                                   |
| Management back                        | generation 5 (the scheduler's reissue) activated within 7 s; guards evaluate again                                                                                                                                                                                 |

Not exercised against real management (covered by the fake control plane only): tampered
signatures and certificates, replay, conflicting generation, partial or mismatched downloads,
rollback to an earlier artifact (needs a second artifact), a tampered cache.
