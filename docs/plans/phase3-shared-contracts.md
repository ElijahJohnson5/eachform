# Phase 3 shared draft contracts

> **Superseded (P3-P, 2026-12-03).** The canonical versions are now in
> [`protocol/README.md`](../../protocol/README.md) (sections Builds and artifacts, Installations,
> Signatures and Control-plane API bodies), [`protocol/schemas/`](../../protocol/schemas/) and
> [`protocol/fixtures/`](../../protocol/fixtures/); where they differ from this draft, they win.
> The signature choice and its evidence are in [docs/phase3/signing.md](../phase3/signing.md).
> Differences from the draft below:
>
> **Signatures (§1)**
>
> - Parameter set SLH-DSA-SHA2-128s, wire name `slh-dsa-sha2-128s` (the only `alg` in v1). The
>   FIPS 205 context string is the payload type (both Rust and Node support it), in addition to
>   the `adaptive-signature-v1\n<payloadType>\n` message prefix.
> - Signatures and public keys are canonical unpadded base64url with fixed lengths (10,475 and
>   43 characters); the schema rejects other lengths and non-zero trailing bits.
> - Key ids match `^[a-z0-9][a-z0-9-]{0,63}$`. Certificates: `purposes` 1–3 unique values;
>   `notBefore` inclusive, `notAfter` exclusive; `keyId` must differ from `issuer`.
> - Verification order and the typed error codes are fixed (README, Signatures): `invalid_envelope`,
>   `wrong_payload_type`, `unknown_root`, `alg_mismatch`, `certificate_signature_invalid`,
>   `invalid_certificate`, `issuer_mismatch`, `certificate_not_yet_valid`, `certificate_expired`,
>   `wrong_purpose`, `key_mismatch`, `signature_invalid`, `invalid_payload`. Payload size is
>   checked against the payload document's limit before the signature.
> - New documents: `signed-envelope`, `key-certificate`, `trust-root` (1–16 roots, unique ids),
>   `public-key` and `signing-key` (the private key file: `privateKey` 64 bytes + `publicKey`,
>   mode 0600).
>
> **Source bundle (§2)**
>
> - "At most 4 levels deep" is 1–4 path segments. Values are canonical padded base64 of UTF-8
>   text. `feature.json` is required. New: no two paths may differ only in ASCII case, and no
>   path may also be a directory of another path.
>
> **Artifact descriptor and build report (§3)** (aligned with P3-M, main 57fa9c5)
>
> - File digests are the sha256 of the exact uploaded bytes, JSON files included.
> - The manifest is always `manifest.json`; file paths are 1–4 segments ending in `.json` or
>   `.wasm`, with the same case and directory rules as source paths. File sizes ≤ 64 MiB.
> - `build.buildRunId` is a UUIDv7 (not a ULID). `build.toolchain` is a map of up to 16
>   `name → version or digest` strings.
> - Build report: stage `outcome` is `succeeded`, `failed` or `skipped`; diagnostics have an
>   optional `column`; test names ≤ 128 characters. A `succeeded` report has no failed stage, no
>   failed test and no error diagnostic. The report blob is referenced by the digest and size of
>   its exact bytes (no canonical-bytes requirement).
>
> **Installation snapshot and index (§4, §5)**
>
> - `environment.id` is a UUIDv7. `issuedAt`/`notAfter` are `utcSeconds` (second precision; the
>   control plane must truncate). Generations are 1 to 2^53 − 1. Limits: 4,096 installations,
>   1,024 artifacts, 2 MiB.
> - Index: every listed tenant has 1–64 hooks, sorted and unique.
> - Helpers `installation_index_for` / `installationIndexFor` build the index from a snapshot and
>   each artifact's manifest (`logic` keys).
>
> **Runtime sync and ack (§6)**
>
> - The `snapshots/latest` body is the `runtime-sync-response` document; its semantic stage checks
>   the index names the snapshot's object digest, generation, app and environment.
> - Ack: `activeGeneration`, `activeSnapshot` and `previousGeneration` are optional (they must be
>   absent for `unknown`, present for `active`/`expired`); `previousGeneration` < `activeGeneration`;
>   `lastError.code` matches `^[a-z][a-z0-9_]{0,63}$`; `killSwitch.entries` ≤ 512.
> - Artifacts and blobs are served for the newest 10 generations only (P3-M).
>
> **Kill switch (§7)**
>
> - `deny` entries may carry an optional `reason`; `disable` entries require `reason`, and
>   `overrideRequired`, when present, must be `true`. Both lists are optional (≤ 256 entries).
>
> **Management and build-worker API (§8, §9)** (aligned with P3-M)
>
> - Bodies have no `protocol` member. Times in them are `utcInstant` (fractional seconds allowed).
> - `build-created` is `{buildRunId, state}`; `build-status` is `{id, state, attempts,
>   artifactDigest?, report?}` (each optional value may also be `null`; `report` is the
>   `build-report` document).
> - The completion's `report` is a blob reference `{digest, size}`, uploaded first, equal to the
>   descriptor's `build.report`; blob uploads carry the lease token in `x-adaptive-lease-token`.
> - `installation-state` (the answer to installation `PUT`, `disable` and `rollback`) is `{id,
>   tenant, feature, artifact, version, grants, collections, state: enabled|disabled,
>   previousArtifact, observed: {generation, artifact, at}}`.
> - `contract-registration` is `{id, digest}` with a UUIDv7 id; `draft-created` is `{revision,
>   sourceDigest}`.
>
> **Health and outcomes (§10)**
>
> - `mode`, `state` and `notAfter` are optional health members (`state` is `active`/`expired`
>   when known, `unknown` otherwise). Rust keeps the Phase 1/2 `RuntimeHealth` and adds
>   `RuntimeHealthReport` with the new members. `snapshot_expired` and `state_unknown` are new
>   `unavailable` kinds.

**Status:** tentative draft for P3-P (protocol), P3-M (management), P3-B (build worker), P3-R
(runtime), P3-S (SDK/CLI) and P3-U (UI). **P3-P owns the canonical versions.** Once they land in
`protocol/README.md`, `protocol/schemas/` and `protocol/fixtures/`, those win. P3-P may change
anything here with a reason, and records the differences at the top of this file when it merges.
Decisions: [phase3-plan.md](phase3-plan.md), ADR-0008, ADR-0010.

Conventions carry over from Phases 1 and 2:

- JSON is canonical (RFC 8785) and digests are `sha256:<64 hex>`.
- Every document has `"protocol": 1` and is a closed object, with bounded sizes, counts and
  strings.
- Times are RFC 3339 UTC strings with second precision (`2026-12-03T10:00:00Z`).
- Identifiers: feature ids and collection names follow the existing protocol patterns. App slugs
  and environment names match `^[a-z][a-z0-9-]{0,62}$`. Tenant external ids follow the existing
  tenant pattern.

## 1. Signatures (ADR-0010)

**Signed envelope.** Every signed object uses this shape:

```json
{
  "protocol": 1,
  "payloadType": "adaptive/installation-snapshot",
  "payload": { "...": "the document, embedded as JSON" },
  "signature": { "keyId": "online-2026-12a", "alg": "slh-dsa-sha2-128s", "value": "<base64url>" },
  "certificate": { "...": "a signed envelope whose payloadType is adaptive/key-certificate" }
}
```

- **Payload types:** `adaptive/key-certificate`, `adaptive/artifact`,
  `adaptive/installation-snapshot`, `adaptive/installation-index`.
- **Signing input (domain separated):** the bytes
  `adaptive-signature-v1\n<payloadType>\n<canonical JSON of payload>`. The signature is SLH-DSA
  with an empty context, unless the spike shows both Rust and Node support a context string (then
  `ctx = payloadType`).
- **Envelope digest:** `sha256` of the canonical JSON of the whole envelope. **Object digest:**
  `sha256` of the canonical payload. Signatures are not part of the object digest, so re-signing
  does not change an artifact's identity.
- A key certificate is signed directly by a root (it has no `certificate` of its own). Every other
  envelope carries exactly one certificate (one level: root → online key).

**Key certificate payload:**

```json
{
  "protocol": 1,
  "keyId": "online-2026-12a",
  "alg": "slh-dsa-sha2-128s",
  "publicKey": "<base64url>",
  "purposes": ["artifact", "snapshot", "index"],
  "notBefore": "2026-12-01T00:00:00Z",
  "notAfter": "2027-03-01T00:00:00Z",
  "issuer": "root-2026a"
}
```

**Trust root** (configured on runtimes and SDKs; several roots allow rotation):

```json
{
  "protocol": 1,
  "roots": [{ "keyId": "root-2026a", "alg": "slh-dsa-sha2-128s", "publicKey": "<base64url>" }]
}
```

**Verifying a signed envelope:**

1. Find the certificate's issuer among the trusted roots.
2. Check the certificate's signature and its time window at the time of verification.
3. Check that the purpose matches the payload type.
4. Check the envelope's signature under the certificate's key.
5. Decode the payload strictly.

Any failure rejects the envelope with a typed error.

## 2. Source bundle (draft push; CLI and web upload)

```json
{
  "protocol": 1,
  "feature": "installation-compliance",
  "files": { "feature.json": "<base64>", "hooks/before-complete.ts": "<base64>", "...": "..." }
}
```

- **Paths:** relative POSIX paths with no `..`, no absolute paths, no backslashes and no
  dot-segments, and at most 4 levels deep.
- **Allowed extensions:** `.json`, `.ts`, `.md`.
- **Limits:** at most 64 files, 256 KiB per file, and 1 MiB decoded in total.
- **`sourceDigest`** is the digest of the canonical source bundle. Pushing identical source twice
  returns the existing revision.
- The source layout matches `examples/features/installation-compliance`: `feature.json` is the
  manifest template, plus `storage.json`, `ui/*.json`, `hooks/*.ts` and an optional
  `tests/acceptance.json`. Only the guest SDK is importable, and there is no `package.json` or
  npm dependency. P3-B defines the exact rules, and P3-P records them.

## 3. Artifact descriptor (`adaptive/artifact`)

```json
{
  "protocol": 1,
  "app": "fieldservice",
  "feature": "installation-compliance",
  "version": "1.1.0",
  "manifest": { "path": "manifest.json", "digest": "sha256:…", "size": 1234 },
  "files": {
    "manifest.json": { "digest": "sha256:…", "size": 1234 },
    "ui/inspection-panel.json": { "digest": "sha256:…", "size": 999 },
    "hooks/before-complete.wasm": { "digest": "sha256:…", "size": 1048576 },
    "storage.json": { "digest": "sha256:…", "size": 512 }
  },
  "source": { "digest": "sha256:<sourceDigest>" },
  "contract": { "digest": "sha256:<contract snapshot built against>" },
  "build": {
    "buildRunId": "<ulid>",
    "report": { "digest": "sha256:…", "size": 2048 },
    "toolchain": {
      "extism-js": "1.7.0",
      "binaryen": "133",
      "guest-sdk": "<digest>",
      "image": "sha256:…"
    }
  }
}
```

- **Artifact digest:** the object digest of the descriptor. Installations reference it.
- **Blobs:** every file, the report and the source bundle are stored content-addressed as
  `blobs/sha256/<hex>`.
- **Manifest:** the built `manifest.json` is the existing protocol `feature-manifest`, with file
  refs relative to the artifact root.
- **Signing:** the descriptor is signed (an envelope) only when a publisher approves it. Before
  approval, the descriptor exists unsigned.

**Build report** (a blob, not signed separately):

```json
{
  "protocol": 1,
  "outcome": "succeeded",
  "stages": [{ "name": "validate|compile|test", "outcome": "…", "durationMs": 0 }],
  "diagnostics": [{ "severity": "error", "file": "…", "line": 1, "code": "…", "message": "…" }],
  "tests": [{ "name": "…", "outcome": "passed", "expected": {}, "actual": {} }],
  "reproducible": true
}
```

- **Outcome:** `succeeded` or `failed`.
- **Diagnostics:** severity is `error`, `warning` or `info`. Messages are bounded and sanitized.
- **Tests:** outcome is `passed` or `failed`.
- **`reproducible`:** `true`, `false` or `null` when not checked.

## 4. Installation snapshot (`adaptive/installation-snapshot`)

```json
{
  "protocol": 1,
  "app": "fieldservice",
  "environment": { "id": "<ulid>", "name": "production" },
  "generation": 42,
  "issuedAt": "…",
  "notAfter": "…",
  "contract": { "digest": "sha256:…" },
  "artifacts": ["sha256:<artifact digest>", "..."],
  "installations": [
    {
      "tenant": "tenant-a",
      "feature": "installation-compliance",
      "artifact": "sha256:…",
      "grants": ["jobs.read", "inspections.write"],
      "collections": ["inspections"]
    }
  ]
}
```

- Each installation is the managed equivalent of an `adaptive.local.json` installation, with an
  artifact digest instead of a path. The contract digest refers to the immutable contract
  snapshot blob, which is the existing `contract-bundle` document.
- `artifacts` is the sorted, deduplicated set of digests the installations reference.
- Installations are sorted by (tenant, feature), and each pair appears once.
- `generation` strictly increases per environment.
- `notAfter` = `issuedAt` + the environment's lease.

## 5. Installation index (`adaptive/installation-index`)

```json
{
  "protocol": 1,
  "app": "fieldservice",
  "environment": { "id": "<ulid>", "name": "production" },
  "generation": 42,
  "snapshot": "sha256:<snapshot object digest>",
  "issuedAt": "…",
  "notAfter": "…",
  "tenants": { "tenant-a": { "hooks": ["job.beforeComplete"] } }
}
```

- Every snapshot generation has exactly one index. A tenant or hook missing from the index means
  "proven to have no guard".
- **The SDK proceeds without the runtime only if all of these hold:**
  - the index verifies under the trust root;
  - its environment matches;
  - `now < notAfter`;
  - its generation is at least the highest the SDK has seen from the runtime;
  - the tenant has no guard on the hook.

## 6. Runtime sync API (control plane, `/api/v1/runtime/*`)

Every request carries `Authorization: Bearer <runtime credential>` (one environment, scope
`runtime:sync`) and an `x-trace-id`.

| Request                                  | Response                                                                                                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/v1/runtime/snapshots/latest`   | `200 { "snapshot": <envelope>, "index": <envelope> }` with `ETag: "<snapshot envelope digest>"`. `304` if `If-None-Match` matches. `404` if none |
| `GET /api/v1/runtime/artifacts/{digest}` | `200` with the signed artifact envelope. Only for an artifact in one of the environment's retained snapshots; otherwise `404`                    |
| `GET /api/v1/runtime/blobs/{digest}`     | `200` with the bytes (`application/octet-stream`). Only for blobs referenced by such an artifact or contract; otherwise `404`                    |
| `POST /api/v1/runtime/ack`               | `204`. Body: the runtime ack below                                                                                                               |

**Runtime ack:**

```json
{
  "protocol": 1,
  "instanceId": "<stable id, persisted in the cache dir>",
  "runtimeVersion": "0.1.0",
  "state": "active",
  "activeGeneration": 42,
  "activeSnapshot": "sha256:…",
  "previousGeneration": 41,
  "lastError": { "code": "signature_invalid", "message": "…", "generation": 43 },
  "killSwitch": { "digest": "sha256:…", "entries": 1 },
  "observedAt": "…"
}
```

- **`state`:** `active`, `expired`, `unknown` or `error`.
- **Optional members:** `lastError` (with an optional `generation`) and `killSwitch`.

**Runtime acceptance:** ADR-0008's rules 1–4, plus these:

- A snapshot whose `notAfter` has passed is never activated.
- Artifacts are verified against their envelope, then every blob against its digest and size,
  before activation.
- Everything is staged in the cache dir and activated by an atomic swap.
- The persisted state is the active and previous snapshot envelopes, the artifact envelopes and
  blobs, and the instance id. It is re-verified on restart.
- A cold start with no valid persisted snapshot is state `unknown`, and everything fails closed.

## 7. Local kill switch (`adaptive.policy.json`, host operator, read by the runtime)

```json
{
  "protocol": 1,
  "deny": [
    { "feature": "installation-compliance", "tenant": "tenant-a", "hook": "job.beforeComplete" }
  ],
  "disable": [{ "feature": "x", "tenant": "tenant-a", "overrideRequired": true, "reason": "…" }]
}
```

- **Optional fields:** `tenant` and `hook` (absent = all).
- **`deny`:** forces `Denied` with reason code `killSwitch`.
- **`disable`:** hides the UI and removes the guards. ADR-0006 makes every guard required, so
  disabling a feature with guards needs `overrideRequired: true`, and the runtime logs it as a
  privileged action.
- **Reading:** the runtime reads the file at start and on change (poll), and reports it in the ack.
  An invalid file keeps the previous policy and reports an error. At start with an invalid file,
  everything is denied.

## 8. Management machine API (`/api/v1`, user-bound CLI tokens)

Tokens are scoped and expiring. Their scopes are `contracts:write`, `drafts:write`,
`builds:write`, `releases:approve` and `installations:write`, and they are always limited to the
user's role. Every route resolves the organization from the token and the path, never from a body
id alone.

| Request                                                                      | Body → response                                                                                                           |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/apps/{app}/environments/{env}/contracts`                       | Contract bundle → `{ id, digest }`. Immutable; the same digest is idempotent                                              |
| `POST /api/v1/apps/{app}/environments/{env}/contracts/{digest}/activate`     | → `204`. Publisher role                                                                                                   |
| `POST /api/v1/apps/{app}/features/{feature}/drafts`                          | Source bundle → `{ revision, sourceDigest }`                                                                              |
| `POST /api/v1/apps/{app}/features/{feature}/drafts/{revision}/builds`        | `{ environment }` (whose active contract to build against) → `{ buildRunId }`                                             |
| `GET /api/v1/builds/{id}`                                                    | → `{ state, artifactDigest?, report? }`                                                                                   |
| `POST /api/v1/builds/{id}/approve`                                           | `{ artifactDigest }` (must equal the build's) → signed artifact envelope. Publisher role. Approval is bound to the digest |
| `PUT /api/v1/apps/{app}/environments/{env}/installations/{tenant}/{feature}` | `{ artifactDigest, grants, collections }` → installation with desired state. Publisher role                               |
| `POST …/installations/{tenant}/{feature}/disable` and `/rollback`            | `{ reason }` → new desired state (rollback = the previous approved artifact as a new generation). Publisher role          |

**Build states:** `queued`, `leased`, `running`, `succeeded`, `failed`, `cancelled` and
`expired` (lease lost after the maximum attempts).

**Installation checks:**

- The artifact is approved, and was built for this app.
- Its manifest's `requires` are satisfied by the environment's active contract.
- Its grants and collections are subsets of what it requests.
- The tenant is mapped explicitly (`external_tenants`).

Every state change writes an audit event (actor, action, scope, previous/new, reason, trace id,
no payload secrets). Changes to desired state also write an outbox row that publishes the next
snapshot generation.

## 9. Build-worker API (`/api/v1/build-worker/*`, platform credential `build:lease`)

| Request                           | Body → response                                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /lease`                     | `{ workerId }` → `200 { buildRunId, leaseToken, leaseExpiresAt, attempt, feature, app, source: <source bundle>, contract: <contract-bundle> }` or `204` |
| `POST /builds/{id}/heartbeat`     | `{ leaseToken }` → `{ leaseExpiresAt }`; `409` if the lease is lost                                                                                     |
| `PUT /builds/{id}/blobs/{digest}` | bytes → `204`. The server checks the digest and a size cap                                                                                              |
| `POST /builds/{id}/complete`      | `{ leaseToken, outcome, descriptor?, report }` → `204`. The server checks that every descriptor blob was uploaded with the right digest and size        |

- **Idempotency:** the build run id plus the input digest (the source digest and the contract
  digest) make up the job key. A duplicate completion can't publish twice.
- **What the worker never sees:** signing keys, DB credentials or other organizations' data
  beyond the leased job.

## 10. Runtime ↔ SDK additions (runtime private API, HMAC-signed and MACed as before)

- `GET /v1/installation-index`: `200` with the current index envelope, or `404` in local mode or
  when the runtime has none.
- `GET /v1/health` adds `mode` (`local` or `managed`), `state` (`active`, `expired` or
  `unknown`), `generation` and `notAfter`.
- When `state` is `expired` or `unknown`, guard evaluations return
  `unavailable { kind: "snapshot_expired" | "state_unknown" }`. The SDK treats these as denials
  (fail closed), and slots resolve to nothing.
