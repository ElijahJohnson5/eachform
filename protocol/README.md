# Protocol

The canonical wire protocol, as JSON Schema draft 2020-12. Rust (`crates/protocol`) and TypeScript
(`packages/protocol`) both validate against these files and assert the same fixtures. Versioning
rules are in `docs/adr/0005-protocol-versioning.md`.

## Layout

| Path                                                           | What                                                                               |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `documents.json`                                               | Registry: document name → schema file + pre-parse limits                           |
| `schemas/common.schema.json`                                   | Shared definitions (names, semver, digests, IDs, host context)                     |
| `schemas/contract-bundle.schema.json`                          | Host contract bundle (spec §4.5)                                                   |
| `schemas/feature-manifest.schema.json`                         | Feature manifest, canonical JSON form (spec §5.1)                                  |
| `schemas/guard-envelope.schema.json`                           | Guard input envelope, host → runtime → guest (spec §5.2)                           |
| `schemas/guard-result.schema.json`                             | Pure guard output, guest → runtime                                                 |
| `schemas/evaluation-outcome.schema.json`                       | Aggregated guard outcome, runtime → host SDK                                       |
| `schemas/reference/job.beforeComplete@1.0.0.input.schema.json` | Reference app hook input (spec §12)                                                |
| `schemas/ui-tree.schema.json`                                  | Declarative UI tree for one feature panel (Phase 1 subset)                         |
| `schemas/slot-request.schema.json`                             | Slot resolution request, host SDK → runtime                                        |
| `schemas/slot-resolution.schema.json`                          | Panels with resource calls and record reads, runtime → host SDK                    |
| `schemas/slot-response.schema.json`                            | Same-origin slot route response, host SDK → browser                                |
| `schemas/navigation-request.schema.json`                       | Navigation entries for a page surface, host SDK → runtime (M2 slice 3)             |
| `schemas/navigation-resolution.schema.json`                    | The tenant's navigation entries on that surface, runtime → host SDK                |
| `schemas/page-request.schema.json`                             | One page by slug, with its route context, host SDK → runtime                       |
| `schemas/page-resolution.schema.json`                          | The page and its panel (or none), runtime → host SDK                               |
| `schemas/page-response.schema.json`                            | Same-origin page route response, host SDK → browser                                |
| `schemas/capability-catalog.schema.json`                       | What feature plans may use, derived from the contract (ADR-0015)                   |
| `schemas/feature-plan.schema.json`                             | FeaturePlanV1: a declarative, trusted page or guard plan (ADR-0015, ADR-0022)      |
| `schemas/local-installation-config.schema.json`                | `eachform.local.json`, the runtime's Phase 1 installation file                     |
| `schemas/runtime-health.schema.json`                           | `GET /v1/health` response                                                          |
| `schemas/feature-storage.schema.json`                          | A feature's collections (manifest `storage`, ADR-0011)                             |
| `schemas/feature-record.schema.json`                           | One stored record: system fields and `body`                                        |
| `schemas/submit-request.schema.json`                           | Form submit or button press, browser → host SDK                                    |
| `schemas/submit-response.schema.json`                          | `200` of the submit route: the refreshed panel                                     |
| `schemas/submit-problem.schema.json`                           | Every other answer of the submit route (RFC 9457)                                  |
| `schemas/action-audit-event.schema.json`                       | One action invocation, as passed to the host's `onAudit`                           |
| `schemas/submit-audit-event.schema.json`                       | One record write or refused submit, for the host's `onSubmitAudit`                 |
| `schemas/source-bundle.schema.json`                            | Feature source pushed as a draft revision (Phase 3)                                |
| `schemas/artifact-descriptor.schema.json`                      | Built artifact (payload `eachform/artifact`)                                       |
| `schemas/build-report.schema.json`                             | Stages, diagnostics and tests of one build run                                     |
| `schemas/installation-snapshot.schema.json`                    | Desired installations of an environment (payload `eachform/installation-snapshot`) |
| `schemas/installation-index.schema.json`                       | Tenants with guards per hook (payload `eachform/installation-index`)               |
| `schemas/kill-switch-policy.schema.json`                       | `eachform.policy.json`, the host-local kill switch                                 |
| `schemas/runtime-ack.schema.json`                              | `POST /api/v1/runtime/ack` body, runtime → control plane                           |
| `schemas/signed-envelope.schema.json`                          | A signed payload with its key certificate (Signatures)                             |
| `schemas/key-certificate.schema.json`                          | Root-signed online key (payload `eachform/key-certificate`)                        |
| `schemas/trust-root.schema.json`                               | Root public keys a runtime or SDK trusts                                           |
| `schemas/public-key.schema.json`                               | One public key file                                                                |
| `schemas/signing-key.schema.json`                              | One private key file (dev and tests)                                               |
| `schemas/runtime-sync-response.schema.json`                    | `GET /api/v1/runtime/snapshots/latest` body                                        |
| `schemas/build-lease-request.schema.json`                      | `POST /api/v1/build-worker/lease` body                                             |
| `schemas/build-lease.schema.json`                              | `200` answer to a lease request                                                    |
| `schemas/build-heartbeat-request.schema.json`                  | Heartbeat body                                                                     |
| `schemas/build-heartbeat-response.schema.json`                 | `200` answer to a heartbeat                                                        |
| `schemas/build-complete-request.schema.json`                   | Build completion body                                                              |
| `schemas/contract-registration.schema.json`                    | Answer to a contract registration                                                  |
| `schemas/draft-created.schema.json`                            | Answer to a draft push                                                             |
| `schemas/build-request.schema.json`                            | Body that starts a build                                                           |
| `schemas/build-created.schema.json`                            | Answer to a build request                                                          |
| `schemas/build-status.schema.json`                             | `GET /api/v1/builds/{id}` answer                                                   |
| `schemas/approve-request.schema.json`                          | Body that approves a build's artifact                                              |
| `schemas/installation-request.schema.json`                     | Body that sets an installation's desired state                                     |
| `schemas/installation-change-request.schema.json`              | Disable or rollback body                                                           |
| `schemas/installation-state.schema.json`                       | An installation's desired and observed state                                       |
| `schemas/change-facts.schema.json`                             | What publishing a revision changes for one tenant (ADR-0027)                       |
| `schemas/publish-policy.schema.json`                           | A provider's publish policy for one environment (ADR-0027)                         |
| `fixtures/{valid,invalid}/<document>/*.json`                   | Conformance fixtures; `<document>` is the registry name                            |
| `fixtures/expectations.json`                                   | Digest of each valid fixture; rejecting stage of each invalid one                  |
| `fixtures/guards/installation-compliance.json`                 | Expected guard result per `job.beforeComplete` envelope fixture                    |
| `fixtures/raw/parse.json`                                      | Byte-exact parse vectors (BOM, bad UTF-8, surrogates, …) as hex                    |
| `fixtures/canonical/rfc8785.json`                              | RFC 8785 canonicalization and number vectors                                       |
| `fixtures/signing/vectors.json`                                | Signed-request vectors (see Runtime private API)                                   |
| `fixtures/compatibility/collections.json`                      | Collection compatibility cases (see Feature storage)                               |
| `fixtures/compatibility/ui-tree-storage.json`                  | Tree against storage cases (see UI trees)                                          |
| `fixtures/change-facts/`                                       | Change facts derivation cases over built bundles                                   |
| `fixtures/installations/index-for.json`                        | `installation_index_for` / `installationIndexFor` cases (Installations)            |
| `fixtures/signatures/vectors.json`                             | Signed envelope vectors and their envelopes (`envelopes/`), see Signatures         |
| `fixtures/signatures/acvp-slh-dsa-sha2-128s.json`              | NIST ACVP SLH-DSA-SHA2-128s subset (keyGen, sigGen, sigVer)                        |
| `fixtures/host-sdk/`                                           | Host-SDK conformance suite: what every server SDK must do (see its README)         |

## Validation stages and limits

Every inbound document goes through the same stages in both languages. A rejection reports the
stage name.

| Stage      | Where       | What                                                                        |
| ---------- | ----------- | --------------------------------------------------------------------------- |
| `limits`   | raw bytes   | Byte size and nesting depth, before parsing (so a parser never sees a bomb) |
| `parse`    | parser      | Strict I-JSON, including no duplicate member names (see JSON profile)       |
| `schema`   | JSON Schema | Types, `additionalProperties: false`, patterns, string/array/map bounds     |
| `semantic` | code        | Cross-references and counts JSON Schema cannot express (table below)        |

| Document                         | Max bytes | Max depth | Semantic checks                                                                                                                                                                                          |
| -------------------------------- | --------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contract-bundle`                | 1 MiB     | 64        | Schema keys exist; permissions are declared; `pageSurfaces`, when present, follow the same rules                                                                                                         |
| `feature-manifest`               | 64 KiB    | 16        | `ui`, `logic` or `pages` non-empty; their keys are in `requires`; page slugs unique                                                                                                                      |
| `guard-envelope`                 | 64 KiB    | 32        |                                                                                                                                                                                                          |
| `guard-result`                   | 16 KiB    | 4         |                                                                                                                                                                                                          |
| `evaluation-outcome`             | 64 KiB    | 8         |                                                                                                                                                                                                          |
| `job.beforeComplete@1.0.0.input` | 64 KiB    | 31        |                                                                                                                                                                                                          |
| `ui-tree`                        | 16 KiB    | 32        | ≤ 200 nodes, node depth ≤ 12, condition depth ≤ 4, `data.<key>` bindings name declared keys; forms, fields, lists and buttons (UI trees)                                                                 |
| `slot-request`                   | 64 KiB    | 32        |                                                                                                                                                                                                          |
| `slot-resolution`                | 512 KiB   | 64        | (feature, panelId) unique; each tree passes the `ui-tree` checks and is ≤ 16 KiB canonical; `data`, `collections`, `forms`, `actions` match the tree (Slot resolutions)                                  |
| `slot-response`                  | 1 MiB     | 64        | As `slot-resolution`, but `data` has every data key: an object per resource key, `null` or a valid `feature-record` per record key                                                                       |
| `local-installation-config`      | 256 KiB   | 8         | Installation features are keys of `features`; (tenantId, feature) unique                                                                                                                                 |
| `runtime-health`                 | 4 KiB     | 4         | `notAfter`, when present, is a real instant                                                                                                                                                              |
| `feature-storage`                | 64 KiB    | 32        | `required` names declared properties (every level); indexes name top-level string, integer or boolean properties                                                                                         |
| `feature-record`                 | 72 KiB    | 32        | `updatedAt` ≥ `createdAt`; body ≤ 64 KiB canonical                                                                                                                                                       |
| `submit-request`                 | 16 KiB    | 16        |                                                                                                                                                                                                          |
| `submit-response`                | 1 MiB     | 64        | The panel passes the `slot-response` panel checks                                                                                                                                                        |
| `submit-problem`                 | 1 MiB     | 64        | `current` exactly with `version_conflict` (409); `errors` only with `invalid_values` (422); `reasons` only with `action_blocked`; panel checks                                                           |
| `action-audit-event`             | 8 KiB     | 4         |                                                                                                                                                                                                          |
| `submit-audit-event`             | 8 KiB     | 4         |                                                                                                                                                                                                          |
| `source-bundle`                  | 1.5 MiB   | 4         | Canonical base64 of UTF-8 text, ≤ 256 KiB per file and 1 MiB in total; `feature.json` or `manifest.json` present, not both; paths (Builds and artifacts)                                                 |
| `artifact-descriptor`            | 256 KiB   | 4         | `files[manifest.path]` equals `manifest`; paths (Builds and artifacts)                                                                                                                                   |
| `build-report`                   | 1 MiB     | 16        | `succeeded`: no failed stage, no failed test, no error diagnostic                                                                                                                                        |
| `installation-snapshot`          | 2 MiB     | 6         | Lease; installations sorted by (tenant, feature), once each; grants, collections, operations sorted unique; operations only on granted collections; `artifacts` = referenced set, sorted (Installations) |
| `installation-index`             | 1 MiB     | 6         | Lease; each tenant's `hooks` sorted unique                                                                                                                                                               |
| `kill-switch-policy`             | 64 KiB    | 4         |                                                                                                                                                                                                          |
| `runtime-ack`                    | 8 KiB     | 4         | `activeGeneration` with `activeSnapshot`, exactly when `active`/`expired`; `previousGeneration` < `activeGeneration`; `observedAt` exists                                                                |
| `signed-envelope`                | 2112 KiB  | 12        | `certificate` exactly when the payload is not a key certificate                                                                                                                                          |
| `key-certificate`                | 4 KiB     | 4         | `notBefore` < `notAfter` (real instants); `keyId` ≠ `issuer`                                                                                                                                             |
| `trust-root`                     | 8 KiB     | 4         | Key ids unique                                                                                                                                                                                           |
| `public-key`                     | 1 KiB     | 2         |                                                                                                                                                                                                          |
| `signing-key`                    | 1 KiB     | 2         | `privateKey` ends with `publicKey`                                                                                                                                                                       |
| `runtime-sync-response`          | 3200 KiB  | 13        | Both envelopes' checks; the index names the snapshot's object digest, generation, app and environment                                                                                                    |
| `build-lease-request`            | 1 KiB     | 2         |                                                                                                                                                                                                          |
| `build-lease`                    | 2944 KiB  | 66        | `leaseExpiresAt` exists; `source.feature` = `feature`; embedded source and contract checks; optional provider `suites` (ADR-0026)                                                                        |
| `build-heartbeat-request`        | 1 KiB     | 2         |                                                                                                                                                                                                          |
| `build-heartbeat-response`       | 1 KiB     | 2         | `leaseExpiresAt` exists                                                                                                                                                                                  |
| `build-complete-request`         | 320 KiB   | 6         | `descriptor` exactly when `succeeded`; descriptor checks; `descriptor.build.report` = `report`                                                                                                           |
| `contract-registration`          | 1 KiB     | 2         |                                                                                                                                                                                                          |
| `draft-created`                  | 1 KiB     | 2         |                                                                                                                                                                                                          |
| `build-request`                  | 1 KiB     | 2         |                                                                                                                                                                                                          |
| `build-created`                  | 1 KiB     | 2         |                                                                                                                                                                                                          |
| `build-status`                   | 1040 KiB  | 17        | `artifactDigest` only when `succeeded`; report checks                                                                                                                                                    |
| `approve-request`                | 1 KiB     | 2         |                                                                                                                                                                                                          |
| `installation-request`           | 8 KiB     | 3         |                                                                                                                                                                                                          |
| `installation-change-request`    | 4 KiB     | 2         |                                                                                                                                                                                                          |
| `installation-state`             | 8 KiB     | 4         | `observed.at` exists                                                                                                                                                                                     |
| `navigation-request`             | 16 KiB    | 8         |                                                                                                                                                                                                          |
| `navigation-resolution`          | 64 KiB    | 8         | (feature, page) and slugs unique; `order` ≥ 0                                                                                                                                                            |
| `page-request`                   | 64 KiB    | 32        |                                                                                                                                                                                                          |
| `page-resolution`                | 512 KiB   | 64        | `page.panel` passes the `slot-resolution` panel checks                                                                                                                                                   |
| `page-response`                  | 1 MiB     | 64        | `page.panel` passes the `slot-response` panel checks                                                                                                                                                     |
| `capability-catalog`             | 1 MiB     | 64        | Keys are `<kind>:<name>`; schema references and relationship targets exist                                                                                                                               |
| `feature-plan`                   | 64 KiB    | 16        | None here: `eachform plan check` checks a plan against a catalog (Capability Catalog and feature plans)                                                                                                  |
| `change-facts`                   | 512 KiB   | 8         | Exactly one `limits` fact; `feature.added` exactly when `installed` is null                                                                                                                              |
| `publish-policy`                 | 64 KiB    | 8         | Rule ids unique; matcher fields (`withinSurface`, `surface`, `action`, `resource`, `hook`, `reason`) only on rules whose every fact kind carries them                                                    |

Depth counts nested arrays and objects. A top-level object has depth 1.

Name patterns (`schemas/common.schema.json`):

- Primitives and permissions: `^[a-z][a-z0-9]*(\.[a-z][A-Za-z0-9]*){1,7}$`, up to 128 characters.
  Examples: `job.details.sidebar`, `users.listSupervisors`.
- Feature IDs and panel IDs: kebab-case, up to 64 characters.
- Components and UI tree data keys: lowerCamelCase.
- Diagnostic IDs: 32 lower-case hex characters, like trace IDs.
- Paths in `local-installation-config` and file references in manifests: `[A-Za-z0-9_-]` runs
  joined by single dots, separated by `/`. `.`, `..`, absolute paths, drive letters, backslashes,
  hidden files and empty segments cannot be written.
- Reason codes: `^[a-z0-9_.-]{1,64}$`.
- Versions: SemVer 2.0.0 without build metadata.
- Ranges: `1.2.3`, `^1.2.3`, `~1.2.3` or `>=1.2.3 <2.0.0`, with npm semantics (a pre-release
  satisfies no range): `eachform_protocol::semver::{satisfies, Range, Version}`.
- Integers: at most 2^53 − 1.

## JSON profile

Every protocol document is JSON in this profile. Receivers (`crates/protocol`,
`packages/protocol`) enforce it, and producers, including the host SDK, must emit only JSON that
satisfies it. `fixtures/raw/parse.json` pins the byte-level rules for both languages.

**Base.** RFC 8259 JSON text, restricted by I-JSON (RFC 7493):

- UTF-8 only. Invalid or overlong sequences and UTF-8-encoded surrogates are rejected, and so is
  a byte-order mark. Whitespace is space, tab, LF and CR only.
- Exactly one value. Trailing data, comments, trailing commas, single quotes, `NaN`, `Infinity`,
  leading `+` and leading zeros are rejected.
- No lone surrogates, raw or escaped (`"\ud800"`). JavaScript's `JSON.stringify` emits a lone
  surrogate as `\ud800`, so a JS producer must check `String.prototype.isWellFormed` (the TS
  `toBytes` and `canonicalize` do) or the receiver rejects the whole document.
- **No duplicate member names** in any object at any depth, including free-form data such as the
  envelope's `input` and embedded host schemas. Names are compared after unescaping (`"a"` and
  `"\u0061"` are duplicates) and code point by code point: case variants (`a`/`A`) and
  differently normalized names (NFC U+00E9 and NFD `e` U+0301) are different names. Unicode is never
  normalized. `__proto__` is an ordinary member name.

**Limits.** Byte size and nesting depth (table above) are checked on the raw bytes before
parsing. Both parsers also reject more than 127 levels of nesting on their own (serde_json's
recursion limit), but no document allows more than 64.

**Numbers.** Every number is an IEEE 754 binary64 value, parsed with correct rounding (Rust:
`serde_json` with `float_roundtrip`, TS: `Number()`), so a decimal maps to the same double in both
languages. This holds even when `serde_json`'s `arbitrary_precision` feature is on, which Laravel
Rust enables for any build that includes `apps/management`: the Rust parse stage rewrites every
number as a double, or as the exact integer when it is written as one and fits 64 bits.

- A number whose magnitude overflows a double (`1e400`) is rejected at `parse`. Underflow
  (`1e-400`) parses as `0`. `-0` is accepted and written as `0` in canonical form.
- Schema `integer` accepts any integral value, including `500000.0` and `5e5`. Protocol integers
  are capped at 2^53 − 1. Larger integers in free-form data (envelope `input`) are accepted but
  lose precision exactly as in JavaScript: `9007199254740993` canonicalizes to
  `9007199254740992`.
- The canonical form (RFC 8785, ECMAScript `Number.prototype.toString`) never writes an integral
  value below 10^21 with a fraction or exponent. For example, `9e15` becomes `9000000000000000`,
  `500000.0` becomes `500000`, and `1E21` becomes `1e+21`. This means the canonical form can be
  longer than the input (`9e20` is 4 bytes, its canonical form 21). The runtime re-checks the
  canonical envelope against the byte limit. The `9000000000000000.0` quoted in the sandbox
  review (finding 14) was `serde_json`'s display of an `f64` value, not canonical output.

**Restricted strings.** These fields can be rendered to people, written to logs or put into model
prompts, so their schema `pattern` forbids characters that hide, reorder or break text:

| Forbidden                                                         | `message` | `description`          |
| ----------------------------------------------------------------- | --------- | ---------------------- |
| C0 controls U+0000–U+001F                                         | all       | all except LF (U+000A) |
| DEL and C1 controls U+007F–U+009F                                 | yes       | yes                    |
| Line and paragraph separators U+2028, U+2029                      | yes       | yes                    |
| Bidi embeddings, overrides, isolates U+202A–U+202E, U+2066–U+2069 | yes       | yes                    |
| Invisible format characters U+200B, U+2060–U+206F, U+FEFF         | yes       | yes                    |
| Interlinear annotation U+FFF9–U+FFFB                              | yes       | yes                    |
| Tags and variation selectors supplement U+E0000–U+E01EF           | yes       | yes                    |

`message` appears in `guard-result` and in `evaluation-outcome` reasons, and in `ui-tree` string
literals, alert bodies and titles and key-value labels. `description` appears in contract bundles
and feature manifests. The following characters stay allowed because ordinary
text needs them: ZWJ and ZWNJ (emoji sequences, Persian, Indic scripts), the weak bidi marks LRM,
RLM and ALM (mixed-direction text, which cannot override), emoji variation selectors
U+FE00–U+FE0F, the soft hyphen, combining marks, and markup characters such as `<` and `&`.
`fixtures/valid/guard-result/message-restricted-range-neighbours.json` pins the edges of every
range.

The protocol only guarantees plain text. **Escaping is the renderer's job.** Render `message` as
text, never as HTML or Markdown, and escape it for the output format (HTML, terminal, log line).
Wrap it in a direction isolate (`<bdi>` or `dir="auto"`), because the weak bidi marks are still
allowed. Other strings are either pattern-restricted identifiers or opaque host data (`input`),
which consumers must treat as untrusted.

## Unavailable kinds

`evaluation-outcome` reports why no valid guard result exists in `unavailable.kind`. Every kind
blocks like a denial; none maps to allowed.

| Kind               | Meaning                                                                        |
| ------------------ | ------------------------------------------------------------------------------ |
| `timeout`          | Wall-clock deadline or instruction (fuel) budget exhausted                     |
| `trap`             | Guest trapped, threw, exited or touched a denied capability                    |
| `invalid_output`   | Guest output is not a valid `guard-result` (shape, size, reason code, message) |
| `limit_exceeded`   | Memory, kernel buffer or guard-count limit exceeded                            |
| `input_too_large`  | Envelope over the byte or depth limit; rejected before execution               |
| `not_verified`     | Artifact, signature or installation could not be verified                      |
| `invalid_input`    | Envelope failed validation (parse, schema); fails closed, guest never runs     |
| `cancelled`        | The host or deadline owner cancelled the evaluation                            |
| `snapshot_expired` | Managed mode: the active snapshot's lease ended (Phase 3)                      |
| `state_unknown`    | Managed mode: no valid snapshot, e.g. a cold start (Phase 3)                   |
| `kill_switch`      | The local kill switch denies everything; the tenant has no feature to name     |

`invalid_input` and `cancelled` were added during Phase 0 integration (WP-B2), before any
deployment, because the sandbox produces them. `snapshot_expired` and `state_unknown` were added
in Phase 3 (an additive enum change: older SDKs treat an unknown kind as unavailable, which
fails closed), and `kill_switch` with them (H7). `input_too_large`, `invalid_input`,
`not_verified`, `cancelled`, `snapshot_expired`, `state_unknown` and `kill_switch` may omit
`unavailable.feature` when they concern the whole invocation.

## UI trees

A `ui-tree` is data, never code: there is no HTML, CSS, URL, script or event handler in v1.
Display nodes are `stack`, `text`, `badge`, `alert`, `keyValue`, `when` and `list`; interactive
nodes are `form`, `checkbox`, `input` (`inputType` `text` or `number`), `select` and `button`
(fields in the schema), and the field kind fields of ADR-0035: `dateInput`, `dateTimeInput`,
`moneyInput` (with `currency` and integer `min`/`max` in minor units), `textArea` (`maxLength`
up to 10,000, 2,000 when absent) and `referenceSelect` (`entity`, and `options` naming `items`
bound to a resource data key and the `value`/`label` member of each item). A `keyValue` item may
carry `format` (`date`, `dateTime`, `longText`, `money` with `currency`, `reference` with
`entity` and the same `options` as a reference select, or `choice` with `labels` mapping each
value of a choice field to how it reads), and a record query may carry
`orderBy: {field, direction}`. The root is node depth 1, and the children of a `stack` or
`form`, the `then`/`else` of a `when` and the `item` of a `list` are one deeper.

`data` maps data keys to **sources**:

- a resource call, `{"resource": …, "input": {…}}`, whose `input` holds literals or
  `{"bind": "slot.<field>…"}`. The runtime substitutes those bindings from the validated slot
  context (a missing value becomes `null`) before it returns the calls in a `slot-resolution`;
- a record read, `{"record": {"collection": …, "id": "<record id>" | {"bind": "slot.<field>…"}}}`,
  of a collection in the feature's storage. The runtime substitutes a bound id from the
  validated slot context by the same rules and returns the read as `{"record": {"collection",
  "id"}}` in the `slot-resolution`; the host SDK reads the record for the current tenant. A value
  that is not a record id (`^[A-Za-z0-9_-]{1,64}$`), including a missing or `null` one, withholds
  the panel (fail closed). In the `slot-response`, the key's `data` value is the whole record (`id`,
  `version`, `createdAt`, `updatedAt`, `updatedBy`, `body`), or `null` when there is none, so
  fields are read as `data.<key>.body.<field>` and a form's `expectedVersion` is
  `data.<key>.version`. The SDK validated the body when it wrote it, and additive collection
  versions keep it valid, so the render path needs no collection schemas.

| Rule (stage `semantic` unless noted)                                          | Limit |
| ----------------------------------------------------------------------------- | ----- |
| Record sources per tree                                                       | 4     |
| Forms per tree; form and button ids (`triggerId`, kebab-case) unique together | 4     |
| Fields (`checkbox`, `input`, `select`) per form; names unique per form        | 32    |
| Buttons per tree                                                              | 16    |
| Options per select (schema); option values unique                             | 1–32  |
| List elements rendered (renderer; the rest are not shown)                     | 100   |
| Text input `maxLength` (schema; 500 when absent)                              | 500   |
| Text area `maxLength` (schema; 2,000 when absent)                             | 10000 |

Placement rules: fields only inside a form; no form inside a form or a list item; no field or
button inside a list item; no button inside a form; no list inside a list item. `item.*` binds
only inside a list's `item`. A form's `submit` has `saveRecord`, `thenAction` or both;
`saveRecord` must equal (canonical JSON) the `record` of one of the tree's record sources, so the
browser knows the record and version being edited. `form.<field>` binds must name a field of
the same form; they appear in `thenAction.input` and action step inputs (the submitted value)
and, by ADR-0037, inside the form only: a `when` test reads fields **before** the `when` in
document order (never its own branch), while `requiredWhen`, displayed values and key-value
`when`s may read any field of the form. Never outside a form, in link context or button input.
Computations nest at most 6 deep. A literal select `value` must be an option; a number input's
`min` must not exceed `max`.

`check_tree_storage` (Rust) / `checkTreeStorage` (TS) check a tree against its feature's
`feature-storage` (`fixtures/compatibility/ui-tree-storage.json`): every record source names a
declared collection (`unknown_collection` at `data.<key>`), and for every form with
`saveRecord`, in document order, the collection exists (`unknown_collection` at `form.<id>`),
each field names a property (`unknown_field`) whose type it can hold (`field_type_mismatch`: a
checkbox holds `boolean`, a text input `string`, a number input `number` or `integer`, a select
`string`), a select's options are within the property's `enum`/`const` (`option_not_allowed`),
a kind field holds only its kind (`field_type_mismatch`: `dateInput` a `date`, `dateTimeInput` a
`dateTime`, `moneyInput` `money` in the same currency, `referenceSelect` a `reference` to the
same entity, `textArea` a plain or `longText` string without `enum`/`const`), a query's `orderBy`
names a top-level string, number, integer or boolean property (`unknown_field`,
`field_type_mismatch`), and every required property has a field (`required_field_missing`, in name order). Fields are
reported at `form.<id>.<field>`. The runtime runs it when it loads a bundle; the
`slot-resolution` semantic stage runs it against the collections a panel carries.

Renderers (the React SDK) evaluate expressions and conditions with these rules, so a tree means
the same thing everywhere:

- **Bindings.** `data.<key>.<field>…` reads the resolved output of data key `<key>`,
  `slot.<field>…` reads the slot context. Each segment reads an own member of an object (never
  the prototype chain, so `constructor` is just a missing member). A missing member, or a
  non-object on the way, gives `null`. There are no array indices.
- **`eq` / `ne`.** Strict JSON equality: both `null`, both booleans with the same value, both
  numbers with the same value (`1` equals `1.0`), or both strings with the same code points.
  Objects and arrays are never equal to anything. There is no type coercion.
- **`gt` / `lt`.** True only if the left value is a number strictly greater (less) than the
  bound.
- **`truthy`.** False for `null`, `false`, `0` and `""`; true for everything else, including
  objects and arrays.
- **`not` / `all` / `any`.** Boolean negation, conjunction and disjunction over 1–16 conditions.
- **Display.** `text`, `badge` and `keyValue` values render strings as they are and numbers and
  booleans in their RFC 8785 text form; `null`, objects and arrays render as nothing. Everything
  renders as text, under the rules for `message` above.
- **Conditions and computed values** (ADR-0037) are evaluated by `@eachform/protocol/values`,
  the one evaluator of the renderer, the live preview and the host SDK's submit checks.
  `now.today` is the panel's `now.today` (`YYYY-MM-DD`): the day of the request in the time zone
  of the host's trusted context (UTC by default), computed by the host SDK from its own clock
  and sent only on panels whose tree reads it; never the browser's clock. Computations are exact
  decimals: `add` (2–8), `sub`, `mul`, `round` (to an integer, halves away from zero) and `days`
  (whole days from the first date to the second; an instant counts as its day in
  `now.timeZone`). An operand of the wrong type, or a result beyond 2^53 − 1, gives `null`.
  Money is integer minor units: a product of money and a number is `round(mul(…))`, so a total
  is always whole cents. `form.<field>` is a shown field's current value (what the form would
  submit, `null` while it is empty or not valid yet), and `null` for a hidden one. A key-value
  item with `when` shows only while it holds.
- **Lists.** `items` binds an array (anything else renders nothing); `item` renders once per
  element, for at most the first 100. Inside it, `item` is the element and `item.<field>…` reads
  it like any other binding.
- **Fields.** A checkbox starts checked only if `value` is (or binds to) `true`. A text input
  starts with `value` if it is a string, a number input if it is a number, a select if it is one
  of the option values; otherwise the field starts empty. Labels are plain text.
- **Submitting a form** sends `values`: every checkbox as `true`/`false`, every text input as a
  string (possibly empty, at most its `maxLength` code points), every number input that holds a
  number, and every select with a selected option. Fields under a `when` branch that is not shown
  are not sent; a form is walked in document order and a hidden field counts as empty for
  everything after it. A shown field whose `requiredWhen` holds must be filled in (not empty,
  `null`, `""` or unchecked): "This field is required." `expectedVersion` is the `version` of the record the `saveRecord` source bound
  to, or `null` when it bound `null` or the form has no `saveRecord`. Show `submitLabel` on the
  submit control (the renderer's own label when absent).
- **Buttons** show `label`, ask `confirm` first when present, and send only their `id`: the host
  SDK takes the action and its input from the authoritative tree, never from the browser.
- **Field kinds** (ADR-0035) follow `@eachform/protocol/values`, which the host SDK also uses: a
  date input sends `YYYY-MM-DD`; a date-time input is entered in the viewer's time zone and sent
  as a UTC instant `YYYY-MM-DDTHH:MM:SS.sssZ`; a money input parses the viewer's text with
  integer arithmetic to minor units (more decimals than the currency has is an error, never
  rounded); a reference select offers the first 100 items of its resource and sends the chosen
  id, which the host SDK checks against the resource it reads itself. Empty date, date-time,
  amount and reference fields are not sent, except by a form that saves a record: there they
  are sent as `null`, which removes a stored value (the record schema refuses it for a required
  field, "This field is required."). Only those fields take `null`. `format`ted values display as a calendar date without time-zone shift, an instant in the
  viewer's time zone, money in the viewer's locale, the referenced item's label, or a choice's
  label (a value the labels do not name, such as one added later, shows as it is stored).
- **Order.** A query with `orderBy` lists records by that field: values of the field's type first
  (text by code unit, so dates and instants by time; numbers; `false` before `true`; a choice by
  its position in the property's `enum`), anything else last in either direction, ties by
  (`createdAt`, `id`). The host SDK orders on the server from its own tree and declaration.

### Values in Rust

`eachform_protocol::values` is the Rust port of `@eachform/protocol/values` for a Rust host SDK:
`evaluate`/`test`, `walk_form_rules`, `kind_value_problem`, `stored_kind_problem`,
`reference_choices`, `compare_field_values`/`compare_records`/`sort_records`, `request_day` and
`is_calendar_date`/`is_utc_instant`. It passes every case of `fixtures/host-sdk/values/` and
`fixtures/expressions/` (`crates/protocol/tests/host_sdk_values.rs`, `values_expressions.rs`),
with and without `serde_json`'s `arbitrary_precision`: every JSON number is read as the double
`JSON.parse` makes of it. Where it has to stand in for ECMAScript:

- **Exact decimals** take a number's shortest round-trip digits (`{:e}`, the digits
  `Number::toString` picks), compute on decimal digits as `BigInt` does, and parse the exact
  result back with correct rounding. Operands and results beyond ±(2^53 − 1) give `null`; a
  negative zero result is `0`.
- **Text** orders by UTF-16 code unit (`compare_code_units`); length limits count code points.
  Date and instant digits are ASCII only.
- **Money limits** are written in en-US (`Enter $1.00 or more.`) from tables of CLDR currency
  digits and en-US symbols generated from Node 26.14 (ICU 78.3), with no locale data. The TS SDK
  writes them in the host process's default locale.
- **Time zones** come from the IANA database bundled in `jiff-tzdb` (never the machine's
  zoneinfo), looked up case-insensitively, plus what `Intl` accepts beyond IANA names: ICU's
  three-letter ids (`PST`, `JST`) and offsets (`+05:30`). ICU's `SystemV/*` ids are not known
  (UTC fallback). A rule change newer than one of the two databases can move a day near a
  transition until both have it. `request_day` takes the instant as an argument (no clock) and is
  `None` only beyond what an ECMAScript `Date` holds (±8.64e15 ms), where TS throws.

## Feature storage

A feature's manifest may point at a `feature-storage` document (`storage`, a digest-pinned file).
It declares the feature's **collections**. The host server SDK stores their records behind a
storage adapter (ADR-0011); the runtime only checks that UI trees reference declared collections.

| Member                | Rule                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------- |
| collection name       | `^[a-z][a-zA-Z0-9]{0,31}$`, at most 16 per feature                                       |
| `version`             | Integer from 1. A higher version must be additive (below)                                |
| `record`              | Record body schema: a closed JSON Schema 2020-12 subset (below)                          |
| `indexes`             | Up to 4 top-level `string`, `integer` or `boolean` properties, the only filterable ones  |
| `maxRecordBytes`      | 2 to 65536: largest RFC 8785 canonical UTF-8 size of a record body. Required, no default |
| `maxRecordsPerTenant` | 1 to 1,000,000 records per tenant. Required, no default                                  |

**Record schemas.** A record schema is `{"type": "object", "additionalProperties": false,
"properties": {…}}` with optional `required`, `title`, `description` and `$schema` (2020-12
only). Each property is a field schema with a single `type` and only that type's keywords:

| `type`              | Keywords besides `title` and `description`                                                  |
| ------------------- | ------------------------------------------------------------------------------------------- |
| `string`            | `enum`, `const`, `minLength`, `maxLength`, `kind`, `entity`                                 |
| `number`, `integer` | `enum`, `const`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf` |
| `integer` only      | `kind` (`money`), `currency`                                                                |
| `boolean`           | `const`                                                                                     |
| `array`             | `items` (required), `minItems`, `maxItems`, `uniqueItems`                                   |
| `object`            | `properties` and `additionalProperties: false` (both required), `required`                  |

Field and property names are `^[a-z][a-zA-Z0-9]{0,31}$`, at most 64 per object. There is no
`null` type (leave a field out instead), no type list, and no `$ref`, `$defs`, `$id`,
combinators, or open objects and arrays. Every record is therefore closed all the way down, Rust
and Ajv strict mode agree on the schema (both tests compile every fixture's record schemas), and
compatibility is decidable.

**Field kinds** (ADR-0035). A `string` may carry `kind`: `date` (a calendar day `YYYY-MM-DD`,
years 0001-9999, no time zone), `dateTime` (a UTC instant, exactly `YYYY-MM-DDTHH:MM:SS.sssZ`),
`longText` (several lines) or `reference` with `entity` (the id of a host entity, as the
catalog's `names` relationships call it). An `integer` may carry `kind: "money"` with an ISO 4217
`currency`: integer minor units, never a float. Stage `semantic`: `entity` and `currency` come
exactly with their kind; no `enum` or `const` with a kind; no length bounds on `date` and
`dateTime`; no `multipleOf` on `money` (`fixtures/invalid/feature-storage/kind-*.json`). The host
SDK checks stored dates and instants in code (no regular expression) and checks references against
the catalog resource it reads itself; `kind` is never a `format`.

**No regular expressions.** The subset has no keyword that makes a validator run a regular
expression: no `pattern`, `patternProperties`, `propertyNames` or `format`, at any depth
(`fixtures/invalid/feature-storage/*-pattern*.json`). A record schema is feature content, so a
pattern in it would be untrusted code: the host SDK validates submitted values with Ajv, whose
`RegExp` is V8's backtracking engine, so one catastrophic pattern and one crafted value would
stall the host's event loop for every tenant (WP-P2R finding 1, `docs/phase2/security-review.md`).
The runtime refuses a bundle whose storage has one (the document is invalid), and the host SDK
refuses such a declaration even if a runtime sends it. Use `enum`, `const` and length bounds, or
validate the shape in a host action. A later protocol version may allow `pattern` again once
every validator compiles it with a linear-time engine (RE2-style, as Rust's `regex` crate) and
bounds its size; that is an additive change.

**Records** (`feature-record`) carry system fields that the SDK manages outside the body: `id`
(`^[A-Za-z0-9_-]{1,64}$`), `version` (from 1, bumped by every write), `createdAt` and `updatedAt`
(UTC, `YYYY-MM-DDTHH:MM:SS.sssZ` exactly, as `toISOString` writes it, so text order is time
order) and `updatedBy` (the actor id). The `body` is what the record schema describes. There is
no tenant, feature or collection in a record: the SDK derives them from trusted context and the
storage key.

**Compatibility.** `check_storage_compatibility` (Rust) and `checkStorageCompatibility` (TS)
compare a feature's previous and next storage and return every issue, in a fixed order
(`fixtures/compatibility/collections.json`). `check_collection_compatibility` /
`checkCollectionCompatibility` do the same for one collection. Records written under the
previous definition must stay valid and indexed:

| Change                                                                          | Issue code                           |
| ------------------------------------------------------------------------------- | ------------------------------------ |
| A collection disappears                                                         | `collection_removed`                 |
| `version` decreases (nothing else is compared)                                  | `version_decreased`                  |
| Same `version`, different definition (canonical JSON, including descriptions)   | `same_version_changed`               |
| Higher `version`: a property disappears                                         | `property_removed`                   |
| Higher `version`: a property's schema changes in any way (even a widened bound) | `property_changed`                   |
| Higher `version`: a string `enum` loses or renames a value                      | `property_changed`                   |
| Higher `version`: a property becomes required, or stops being required          | `required_added`, `required_removed` |
| Higher `version`: an index disappears                                           | `index_removed`                      |
| Higher `version`: a new index names a property the previous version already had | `index_on_existing_field`            |
| Higher `version`: `maxRecordBytes` decreases                                    | `max_record_bytes_decreased`         |

Allowed with a higher version: new optional properties, new values in a string `enum` when nothing
else about the property changes (ADR-0035: saved records hold an old value, still allowed;
change facts report them as `schema.additive` `choices`), new indexes on them, new collections,
record and collection titles and descriptions, a larger `maxRecordBytes`, and any
`maxRecordsPerTenant`. Issues are ordered by collection name, then properties by name, added then
removed `required` entries, removed then added indexes, then `maxRecordBytes`. `at` is
`<collection>` or `<collection>.<field>`. A rollback to a lower version is reported as
`version_decreased`; what the SDK then does with newer records is its decision.

## Slot resolutions

`resolve-slot` answers a `slot-resolution`: the panels installed for the slot and tenant, each a
tree as loaded plus what the host SDK must do for it. The runtime is stateless: it never calls a
resource or reads a record itself. Per panel:

| Member        | What                                                                                                                                                                              |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tree`        | The `ui-tree`, bindings unchanged (the renderer and the SDK evaluate them)                                                                                                        |
| `data`        | Every data key of the tree: a resource source as `{"resource", "input"}` with `slot.*` substituted, a record source as `{"record": {"collection", "id"}}` with its id substituted |
| `collections` | The declarations (from the feature's `feature-storage`) of the collections the tree's record sources name, so the SDK validates writes without reading the bundle                 |
| `forms`       | Per form id: `saveRecord` (the record it writes, id substituted, equal to its record source's `data` entry) and `thenAction` (the action's name)                                  |
| `actions`     | Every action the tree's forms and buttons trigger, with the contract's `version`                                                                                                  |

`collections`, `forms` and `actions` are omitted when empty, so a panel without Phase 2
constructs is byte for byte a Phase 1 panel. The runtime withholds a panel (fails closed) when a
resource is not admitted or granted or its input fails the resource's schema, when a substituted
record id is not a record id (also when the slot value is missing or `null`), when a collection
is not declared by the feature's storage or not granted to the installation (`collections` in the
local installation config; absent means none), and when an action is not admitted by
`requires.actions`, not in the contract or needs a permission the installation lacks. Declaring
a collection in the feature's own storage is not a grant (spec §4.5: a feature cannot authorize
itself), so a resolution carries only granted collections. The `semantic` stage checks that every member matches the
tree (`fixtures/{valid,invalid}/slot-resolution`), including `check_tree_storage` against the
carried collections. The SDK re-checks the actions against its own registry and the slot's
allowlist.

## Pages and navigation

M2 slice 3 (ADR-0015). A contract may declare `pageSurfaces`: places where the host renders whole
feature pages (`custom.page` in the reference app, at `/custom/<slug>`), each with a version, a
route `context` schema (`pageSurface.<name>.context`) and permissions. The section is omitted when
empty, so a contract without pages keeps its digest. A manifest's `pages` maps a page id to
`{surface, slug, title, navigation?, audience?, ui}`; `requires.pageSurfaces` admits the surface.
A page id is also the panel id of its tree.

- `resolve-navigation` answers a `navigation-resolution`: the tenant's pages on the surface that
  have a `navigation` entry (`label`, `order`), sorted by (order, feature, page), at most 64. A page
  is listed only if it would be served: the runtime applies the same static checks as for a panel
  (resources admitted and granted, collections granted, actions admitted) and the kill switch.
- `resolve-page` answers a `page-resolution` with the page whose slug matches, its panel built
  exactly like a slot panel with the route context bound as `slot.*`, or **no `page` at all** for
  an unknown slug, another tenant's page, a withheld panel and a page context the surface does
  not accept (the last is `400 invalid_page_context`). Not-found is one document whatever the
  reason.
- Page trees cannot contain buttons or forms that trigger host actions; a page form must save or
  create a feature record (Page records). The runtime refuses such a bundle at load. Slugs are
  unique per (tenant, surface) across features: a collision refuses the configuration.
- `audience` (roles) and navigation placement are host-side: the SDK drops a page whose audience
  does not include one of the actor's roles, then asks the host's `authorize` for the surface
  (`navigate` for listing, `open` for a page); only an exact `true` allows. The browser sees
  only the `page-response` from the host's same-origin route, or a uniform `404`
  `{"error":"not_found"}`.

## Page records

M2 slice 4 (ADR-0016). Pages list, read, create and update the records of their own feature's
collections, only through a host **access class** and only with the operations granted.

- `feature-storage`: a collection may declare `access: {class, anchor}`; `anchor` names a required
  string property of the record schema (the entity the record is about, e.g. a job id).
- `ui-tree` (pages only; the runtime refuses each in a slot tree):
  - `queries`: data source `{"query": {collection, where?, limit?}}`, at most 2 `where` fields
    bound to literals or `slot.*`, `limit` 1 to 50 (default 20). Answered as
    `{items: [record…], truncated}` with at most `limit` items.
  - `link` nodes `{label, page, context?}`: a page of the same feature on the same surface, the
    context bound to literals, `slot.*`, `data.*` or `item.*`. The renderer leaves the URL to the
    host's `Link` component.
  - `form.submit.createRecord {collection, set?}`: `set` maps record fields to expressions the
    runtime substitutes (e.g. the anchor from `slot.jobId`); a `set` field cannot also be a form
    field, and a form cannot both save and create.
  - At most 4 record sources and queries per tree. Page trees cannot have buttons or forms with
    `thenAction`, every page form saves or creates, and every collection a page uses must have
    `access`.
- `local-installation-config`: `collectionOperations: {collection: ["read"|"list"|"create"|
  "update"]}`, keys among the granted `collections`. A page that uses an operation on an
  `access` collection that is not granted is withheld (not found). Collections without `access`
  keep the slot rules (Feature storage).
- `slot-resolution` / `page-resolution` panels carry the resolved `queries`
  (`{collection, where, limit}` with literal values) and forms' resolved `createRecord`
  (`{collection, set}`), so the SDK never evaluates feature expressions.
- `page-submit-request` (browser → host, `POST` same-origin page submit route): `surface`,
  `slug`, `pageContext`, `feature`, `pageId`, `formId`, `values`, `expectedVersion` (required to
  update, absent to create), `idempotencyKey`. The host SDK re-resolves the page for the session's
  actor, takes the collection, record id and anchor from the authoritative tree, decides the
  operation with the access class (`read`/`update` on the stored anchor, `create` on the
  substituted one, `list` on the `where` anchor or, without one, per listed record), validates
  against the record schema and writes with compare-and-set. Answers are `submit-response` or
  `submit-problem` (Submitting): 404 page or record not there for the actor, 403 the access class
  refused, 409 `version_conflict`, 422 `invalid_values`, 503 host rule failed. `submit-audit-event`
  gains an optional `page` (the slug).
- The Capability Catalog's version 2 `storage` section advertises view kinds, field types, limits
  and, per page surface, `recordContext` and the access classes (never their `authorize`).
- Not built yet: cursors (lists scan at most 200 records per query and report `truncated`),
  deletes. Managed mode carries `collectionOperations` in the signed snapshot (ADR-0017,
  Installations).

## Capability Catalog and feature plans

The **Capability Catalog** (`capability-catalog`) is derived by the host SDK from the same
registrations as the contract and pinned to its digest (`contract`). It lists every capability as
`<kind>:<name>` (`slot`, `pageSurface`, `navigation`, `resource`, `action`, `hook`, `component`)
with its version, description, optional `meaning`, permissions, schema keys and relationships
(`reads`, `triggers`, `opens`, `names` with a JSON pointer `field` and an `entity`). It carries the
contract's schemas and the renderer's node list (`pageNodes`: nodes allowed in pages). A
capability is `authorable` only when the host opted in, it needs at least one permission and it
has no schema warnings; actions, hooks, components and slots are never authorable in catalog
version 1. `diagnostics` explain what is not authorable and why. Catalog version 2 adds `storage`
(Page records); `pageNodes` is every renderer node except `button`. A guard hook the host opted
in is authorable without a permission (a guard can only deny, ADR-0022).

A **feature plan** (`feature-plan`, FeaturePlanV1) is trusted, declarative input: pages, each a
`list` or `detail` view over one authorable resource with inputs bound to literals or route context
fields, and display fields bound to output fields, context or literals. `eachform plan check`
checks a plan against a catalog and contract (pins equal the current digests, capabilities
authorable and on the surface, bindings exist with compatible types and directions, required
inputs bound, permissions exactly cover what is used, slugs unique) and prints each problem as a
stable code, a JSON pointer and an alternative. `eachform plan build` lowers a checked plan
deterministically into an ordinary bundle (`manifest.json`, `pages/<id>.json`), which installs and
is verified like any other: nothing in a plan is a new trust path.

A plan may also declare `collections` (record schema, `access` class, `anchor {field, entity}`,
`indexes`, limits) and give a page `views` (up to 4): `list` (a resource or a collection with
`where` and `limit`), `detail`, `create` (with `anchor` bound to route context, and optionally
`set`: record fields the form does not ask for fixed to literals, `{ "<field>": { "const": … } }`)
and `edit` (with `record` bound to the surface's `recordContext`), each with fields and `links` to
other pages of the plan. `plan check` checks them against the catalog's `storage` section (a `set`
literal must be a value of its field: type, `enum`/`const`, lengths, bounds; never the anchor or a
form field; set fields count toward the required ones); `plan build` writes the collections to
`storage.json` and lowers each view to page-tree nodes (`set` into `createRecord.set`, beside the
anchor). A plan that fails the schema gets one `plan.schema` diagnostic per distinct problem, at
the offending value, with `oneOf`/`anyOf` failures explained by the closest alternative
(`explainSchema` in `packages/protocol`).

A plan may also declare `guards` (ADR-0022): per authorable guard hook, up to 8 deny-only rules
`{ id, when?, require, deny { reasonCode, message } }` over JSON pointers into the hook input,
with `all`/`any`, `field` with one of `equals`/`atLeast`/`atMost`/`greaterThan`/`lessThan`,
`count` (array length) and `present`. The first applying rule whose `require` fails denies; a
missing or mistyped field never satisfies a comparison. `plan check` explains unavailable hooks,
unknown fields and mistyped or impossible comparisons (`plan.guard.*`). `plan build` writes a
source bundle (`feature.json`, a generated `hooks/<hook>.ts` that calls the guest SDK's
`defineRuleGuard` with the rules as canonical JSON, optional `tests/acceptance.json`) for the build
worker to compile like any guard. A plan with pages and guards (ADR-0026) adds its page trees and
`storage.json` to that bundle, pinned by the template's `pages` and `storage`, so one artifact
carries both. Approving an artifact with guards needs passing evidence from the provider's own
suite (`build-report.evidence`, never the author's acceptance cases).

## Submitting

The browser posts a `submit-request` to the host's same-origin route `POST /api/eachform/submit`,
with the same CSRF header and origin rules as the slot route. It names the trigger only:
`formId` with `values`, `expectedVersion` (when the form has `saveRecord`: the shown record's
`version`, or `null` to create it; absent otherwise) and an `idempotencyKey` (32 lower-case hex,
new per attempt, reused on retry), or `buttonId` and an `idempotencyKey`. Button ids and form ids
share one namespace in a tree. The host server SDK:

1. derives tenant and actor from `resolveContext`, never from the body;
2. re-resolves the slot with `POST /v1/resolve-slot` (signed, response MACed) for the
   authoritative panel (by `feature` and `panelId`), with its record reads, collections, forms
   and actions (Slot resolutions), and finds the form or button in that tree;
3. checks `values` against the form's fields and the collection's record schema (refusing a
   name the form does not have), applying the form's conditions as the renderer does
   (ADR-0037) over its own resolved data, the validated context and the request's day it
   computes itself: a value sent for a hidden field is ignored (neither checked nor written, so
   a stored value stays), and a shown field whose `requiredWhen` holds must be filled in; then
   the action
   against the panel's `actions` (granted by the runtime), the slot's host-side allowlist and
   its own registered action;
4. writes the record with compare-and-set against `expectedVersion`, then calls the action
   (`thenAction`, or the button's action) with the input mapped on the server: literals,
   `slot.*` from the validated slot context, `form.<field>` from the submitted values, and for
   buttons `data.*` from data it resolves again. Host `authorize` runs first; the call is
   idempotent per (tenant, action, key);
5. reports the call to the host's `onAudit` as an `action-audit-event` (actor, action, trigger,
   input digest, outcome, the `code` of a refusal or failure, trace id, never raw input), and
   every record write (`written`, or `replayed` for a retry of the same attempt) and every
   refusal after the user was identified (`refused` with the problem `code`) to the host's
   `onSubmitAudit` as a `submit-audit-event` (tenant, actor, slot, feature, panel, form or
   button, record collection, id and version, idempotency key, trace id; never values);
6. answers `200` with a `submit-response` (`{"panel": …}`, the refreshed panel or `null`), or a
   `submit-problem`.

`submit-problem` is RFC 9457 problem details: `type`, `title`, `status`, `detail`, `code`,
`traceId`, optional `diagnosticId`, and these extension members:

| Member    | When                                                    | Shape                                                   |
| --------- | ------------------------------------------------------- | ------------------------------------------------------- |
| `panel`   | Whenever the SDK could build the refreshed panel        | A `slot-response` panel, or `null` when it is gone      |
| `current` | Exactly with `version_conflict` (409)                   | `{version, value}` of the stored record, `null` if gone |
| `errors`  | Only with `invalid_values` (422)                        | 1–32 `{field, message}`, plain text for the user        |
| `reasons` | Only with `action_blocked` (a guard blocked the action) | 1–16 `{feature, code, message}`                         |

Codes are `^[a-z][a-z0-9_]{0,63}$`. The renderer special-cases `version_conflict`,
`invalid_values` and `action_blocked` and shows `detail` for the rest.

## Builds and artifacts

Phase 3 manages features through the control plane (`docs/plans/phase3-plan.md`). An engineer
pushes a **source bundle** as an immutable draft revision; the build worker compiles and tests
it into an **artifact** that a publisher approves by digest.

**Source bundle** (`source-bundle`). `files` maps a relative path to the file's bytes in padded
standard base64 (RFC 4648 section 4). The CLI and the web upload send the same JSON, so the
server never unpacks an archive. The layout follows `examples/features/installation-compliance`:
`feature.json` (the manifest template), `storage.json`, `ui/*.json`, `hooks/*.ts` and an
optional `tests/acceptance.json`. A **declarative bundle** (ADR-0017), such as `eachform plan
build` writes, has `manifest.json` (the built manifest, passed through unchanged) instead of
`feature.json`, plus the files it pins (`storage.json`, `pages/*.json`, `ui/*.json`), and no
logic. The build worker (P3-B) owns the rules for what each file may contain; the protocol
checks only the container:

| Rule                                                                                                                                                                                           | Stage      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 1 to 64 files                                                                                                                                                                                  | `schema`   |
| Path: 1–4 segments of `[A-Za-z0-9_-]` runs joined by single dots, `/`-separated, ending in `.json`, `.ts` or `.md` (no `.`, `..`, hidden files, absolute paths, backslashes or empty segments) | `schema`   |
| Value: canonical padded base64 (no whitespace, zero trailing bits) of UTF-8 text                                                                                                               | `semantic` |
| At most 256 KiB per file and 1 MiB in total, decoded                                                                                                                                           | `semantic` |
| `feature.json` or `manifest.json` is present, not both                                                                                                                                         | `semantic` |
| No two paths equal after ASCII lower-casing (case-insensitive file systems)                                                                                                                    | `semantic` |
| No path is also a directory of another (`a.json` and `a.json/b.ts`)                                                                                                                            | `semantic` |

The **source digest** is `digest_json` / `digestJson` of the bundle. Pushing identical source
again returns the existing revision.

**Artifact descriptor** (`artifact-descriptor`, payload type `eachform/artifact`). Its object
digest (the digest of the document) is the **artifact digest**: approvals and installations
reference it, never a version label. `files` lists every file of the artifact (1–4 segments of
`[A-Za-z0-9_-]` runs joined by single dots, ending in `.json` or `.wasm`; no two equal ignoring
ASCII case; no path that is also a directory) with the sha256 of its **exact uploaded bytes**
(also for JSON files: never re-canonicalized) and its size; every file, the build report and the
source bundle are stored content-addressed as `blobs/sha256/<hex>`. `manifest` is the built
`feature-manifest`, always `manifest.json`, with the digest and size of that file, and its file
references are relative to the artifact root. `source` is the source digest, `contract` the
digest of the contract snapshot (a `contract-bundle`) it was built against, and `build` the run
id (UUIDv7), the report blob and the toolchain (name to version or digest). Before approval the
descriptor exists unsigned; approval signs it (Signatures).

**Build report** (`build-report`). Stages (`validate`, `compile`, `test`; each `succeeded`,
`failed` or `skipped`, with a duration), diagnostics (`error`, `warning` or `info`, an optional
file, line and column, a reason code and a `message`), acceptance tests (`passed` or `failed`,
with optional `expected` and `actual` JSON) and `reproducible` (`true` or `false` when the worker
rebuilt and compared, `null` when it did not). Messages follow the `message` rules, so the worker
sanitizes compiler output. A `succeeded` report has no failed stage or test and no error. The
worker uploads it as a blob before it completes the build; the descriptor's `build.report` and the
completion's `report` reference that blob by the digest and size of its exact bytes.

**Ids.** Control-plane record ids (environments in snapshots and indexes, build runs) are UUIDv7
in lower-case hyphenated form (`common.schema.json#/$defs/uuid`). Tenant ids stay host-defined
(`opaqueId`).

The Rust crate exposes `encoding::{base64_encode, base64_decode, base64url_encode,
base64url_decode}` (strict, canonical) and the TS package `base64Encode`, `base64Decode`,
`base64urlEncode` and `base64urlDecode`.

## Installations

**Times.** Phase 3 documents write instants as `utcSeconds`: RFC 3339 UTC with second precision
and a `Z` offset (`2026-12-03T10:00:00Z`). The schema checks the shape, the semantic stage that
the date exists (no `2026-02-30`). `utc::parse_utc_seconds` / `parseUtcSeconds` and
`format_utc_seconds` / `formatUtcSeconds` convert to Unix seconds. Leap seconds are not
representable.

**Installation snapshot** (`installation-snapshot`, payload type `eachform/installation-snapshot`).
The desired state of one environment at one `generation` (1 to 2^53 − 1, strictly increasing per
environment), bound to the app slug and the environment (`{id, name}`), with `issuedAt`,
`notAfter` (at most `issuedAt` + the environment's lease, ADR-0008, and never later than the
signing certificate's `notAfter`: management clamps the lease to it) and the digest of the active
contract snapshot. Each installation is the managed equivalent of an `eachform.local.json`
installation with an artifact digest instead of a bundle path. A tenant or feature that is not
listed has nothing installed, and that state is known. `collectionOperations` (optional,
ADR-0017) grants record operations (`read`, `list`, `create`, `update`) per granted collection,
as in `eachform.local.json`; absent grants none, so a snapshot signed before the member existed
keeps its meaning and its bytes.

| Rule (stage `semantic`)                                                          |
| -------------------------------------------------------------------------------- |
| `issuedAt` and `notAfter` exist, and `notAfter` is later                         |
| Installations sorted by (tenant, feature), each pair once                        |
| `grants` and `collections` of each installation sorted and unique                |
| `collectionOperations` keys among the installation's `collections`; lists sorted |
| `artifacts` sorted, unique, and exactly the set of digests the installations use |

Sorting is by code point; every sorted value is ASCII. The runtime's acceptance rules (ADR-0008
1–4, and `docs/plans/phase3-shared-contracts.md` section 6) need other inputs (its environment,
its active generation, the clock, the artifacts) and are the runtime's. The control plane serves artifacts and blobs only for
the environment's newest 10 generations (`GET /api/v1/runtime/artifacts/{digest}` and
`/blobs/{digest}`), so a runtime more than 10 generations behind syncs the latest snapshot.

**Installation index** (`installation-index`, payload type `eachform/installation-index`).
Exactly one per snapshot generation, with the same app, environment, generation, `issuedAt` and
`notAfter`, bound to the snapshot by its object digest. `tenants` maps an external tenant id to
the hooks that have at least one guard for it (non-empty, sorted, unique). A tenant or hook that
is not listed is proven to have no guard. The host SDK may let a guarded operation proceed during
a runtime outage only when all of these hold: the index verifies under its trust root, its
environment matches, now < `notAfter`, its generation is at least the highest the SDK has seen
from the runtime, and the tenant has no guard on the hook (ADR-0008).
`installation_index_for(snapshot, manifests)` / `installationIndexFor(snapshot, manifests)`
build it from a snapshot and each artifact's built `feature-manifest` (by artifact digest): a
tenant's hooks are the union of the `logic` keys of its installed artifacts.
`fixtures/installations/index-for.json` pins the result in both languages.

**Local kill switch** (`kill-switch-policy`, the host operator's `eachform.policy.json`). `deny`
entries (`feature`, optional `tenant`, `hook` and `reason`) force `denied` with reason code
`kill_switch` (the `reasonCode` pattern `^[a-z0-9_.-]{1,64}$` admits no upper case; drafts said
`killSwitch`). `disable` entries (`feature`, optional `tenant`, a required `reason`, and
`overrideRequired: true`) hide the feature's UI and remove its guards. Every guard is required
(ADR-0006), so the runtime refuses to disable a feature that has guards unless
`overrideRequired` is `true`, and logs it as a privileged action. An absent `tenant` or `hook`
matches all. The runtime reads the file at start and when it changes; an invalid file keeps the
previous policy and reports an error, and an invalid file at start denies everything: one
`kill_switch` denial reason per feature the tenant has installed, or, for a tenant without any
(a denial reason must name a feature), `unavailable` with kind `kill_switch`.

**Runtime ack** (`runtime-ack`, `POST /api/v1/runtime/ack`). The runtime's `instanceId`
(persisted in its cache directory), `runtimeVersion`, `state` (`active`, `expired`, `unknown`
or `error`), the active generation and snapshot object digest (together, required for `active`
and `expired`, absent for `unknown`, optional for `error`), the previous generation (lower),
the last error (`code` such as `signature_invalid`, a `message`, optionally the `generation` it
concerned), the kill switch in force (`digest` and number of `entries`) and `observedAt`.

**Health** (`runtime-health`, Phase 3 additions, all optional): `mode` (`local` or `managed`),
`state` (`active` or `expired` when the installation state is known, `unknown` otherwise) and,
when known, `notAfter`. When `state` is `expired` or `unknown`, guard evaluations return
`unavailable` with kind `snapshot_expired` or `state_unknown` (Unavailable kinds) and slots
resolve to nothing; the SDK treats both as denials. In Rust, `RuntimeHealthReport` carries the new
members; `RuntimeHealth` keeps the Phase 1/2 shape for the local-mode runtime until P3-R
switches.

## Signatures

Artifacts, installation snapshots and installation indexes are signed with **SLH-DSA-SHA2-128s**
(FIPS 205, ADR-0010; the choice and its evidence are in `docs/phase3/signing.md`). An offline
**root** key signs short-lived **key certificates** for online keys; an online key signs the
objects. Runtimes and SDKs trust only root public keys (a `trust-root`, with several roots for
rotation).

**Envelope** (`signed-envelope`): `protocol`, `payloadType`, `payload` (the document, embedded as
JSON), `signature` (`keyId`, `alg`, `value`) and `certificate`, the root-signed key certificate
envelope of the signing key. A key certificate envelope is signed directly by a root and has no
`certificate`; every other envelope has exactly one (the chain is one level deep).

| Payload type                     | Payload document        | Certificate purpose |
| -------------------------------- | ----------------------- | ------------------- |
| `eachform/key-certificate`       | `key-certificate`       | (signed by a root)  |
| `eachform/artifact`              | `artifact-descriptor`   | `artifact`          |
| `eachform/installation-snapshot` | `installation-snapshot` | `snapshot`          |
| `eachform/installation-index`    | `installation-index`    | `index`             |

**What is signed.** The message is the bytes `eachform-signature-v1\n<payloadType>\n` followed by
the RFC 8785 canonical payload, signed with SLH-DSA-SHA2-128s (pure, not pre-hashed) with the
payload type's ASCII bytes as the FIPS 205 context string. The payload type is therefore bound
twice: a signature never verifies for another type. Signatures are 7,856 bytes and public keys 32,
both in canonical unpadded base64url (10,475 and 43 characters; the schema pins the length and
the zero trailing bits). `alg` is `slh-dsa-sha2-128s`, the only v1 value. Production signing is
hedged (fresh randomness); fixtures are signed deterministically so they are reproducible.

**Digests.** The **object digest** is `digest_json(payload)`: an artifact's digest, a snapshot's
digest. Re-signing never changes it. The **envelope digest** is `digest_json(envelope)` (the sync
`ETag`).

**Key certificate** (`key-certificate`): `keyId`, `alg`, `publicKey`, `purposes` (1–3 of
`artifact`, `snapshot`, `index`), `notBefore` (inclusive) and `notAfter` (exclusive) in
`utcSeconds`, and `issuer`, the root's key id. Key ids are `^[a-z0-9][a-z0-9-]{0,63}$`.

**Verification** (`verify_envelope` / `verifyEnvelope`, at a caller-supplied `now`), in this
order; the first failure is the error:

| Step | Check                                                                                                      | Error code                                                              |
| ---- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 1    | The envelope passes the `signed-envelope` stages (limits, parse, schema, semantic)                         | `invalid_envelope` (with the stage)                                     |
| 2    | `payloadType` is the one the caller expects                                                                | `wrong_payload_type`                                                    |
| 3    | The certificate's signer is a trusted root with the same `alg`                                             | `unknown_root`, `alg_mismatch`                                          |
| 4    | The certificate payload is within the `key-certificate` limits, and the root's signature verifies          | `invalid_certificate` (stage `limits`), `certificate_signature_invalid` |
| 5    | The certificate payload is a valid `key-certificate` whose `issuer` is that root                           | `invalid_certificate`, `issuer_mismatch`                                |
| 6    | `notBefore` ≤ now < `notAfter`                                                                             | `certificate_not_yet_valid`, `certificate_expired`                      |
| 7    | The certificate's purposes include the payload type's                                                      | `wrong_purpose`                                                         |
| 8    | The envelope is signed by the certified key id with its `alg`                                              | `key_mismatch`, `alg_mismatch`                                          |
| 9    | The payload is within its document's limits, and the signature verifies under the certificate's public key | `invalid_payload` (stage `limits`), `signature_invalid`                 |
| 10   | The payload passes its document's schema and semantic stages                                               | `invalid_payload` (with the stage)                                      |

A key certificate envelope verified on its own runs steps 1–6 against the envelope itself. The
codes are the same in both languages (`SignatureError::code` / `SignatureError.code`).
`fixtures/signatures/vectors.json` covers every row: valid envelopes (each payload type, a
rotated root, the `notBefore` boundary, one envelope signed by Node), a wrong or untrusted root,
expired and not-yet-valid certificates (including the `notAfter` boundary), a wrong purpose, a
relabelled key, tampered payloads, signatures and certificates, a signature moved between
payloads or types, an unknown `alg`, wrong-length and non-canonical signatures, an oversize
certificate, extra members at every level, a two-level chain and a missing certificate. The
vectors are generated by `crates/protocol/tests/signatures.rs` from fixed test seeds (these keys
are public: never trust them outside tests), which also checks they are reproducible.

**Signing refuses** what a verifier would reject: a payload that is not a valid document of its
type, a key certificate not signed by the root it names (or with a certificate), and any other
payload without a certificate that certifies this signer's key id, public key and algorithm for
the payload's purpose. Times are the verifier's to check.

**Key files.** A private key file (`signing-key`) holds `privateKey` (64 bytes: `SK.seed ||
SK.prf || PK.seed || PK.root`) and `publicKey`. It is written with mode 0600 and never over an
existing file, and a loader refuses one that group or others can access (Unix). Loaders re-derive
the key from its seeds (Rust) or sign and verify a probe (Node, which accepts a mismatched
`PK.root`) and refuse a file whose keys do not belong together. `Debug` never prints a private key.
A `public-key` file is what a root or online key exports.

**API.**

| Rust (`eachform_protocol::signature`)                                                                            | TypeScript (`@eachform/protocol/signature`, Node only)                     |
| ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `verify_envelope::<T>(bytes, &trust, now)`, `verify_envelope_value::<T>(&envelope, &trust, now)` → `Verified<T>` | `verifyEnvelope(payloadType, input, trust, now)`, `verifyEnvelopeValue(…)` |
| `verify_sync_response(bytes, &trust, now)`                                                                       | `verifySyncResponse(input, trust, now)`                                    |
| `Signer` trait; `FileSigner::{generate, read, write, from_key_file, key_file, public_key_file}`                  | `Signer`; `generateSigningKey`, `signerFromKeyFile`, `publicKeyOf`         |
| `EnvelopeSigner::{from_files, new, check, sign_value, sign}` (online key + certificate)                          |                                                                            |
| `sign_value`, `sign_payload`, `certify`                                                                          | `signEnvelope`, `certify`                                                  |
| `TrustRoot::read(path)`, `decode::<TrustRoot>`                                                                   | `parseTrustRoot`                                                           |
| `SignatureError::code()`, `SignedEnvelope::{object_digest, envelope_digest}`                                     | `SignatureError.code`, `Verified.{objectDigest, envelopeDigest}`           |
| `signing_message`, `verify_signature`, `verify_fips205`                                                          | `signingMessage`, `verifySignature`, `verifyFips205`                       |

`now` is Unix seconds (`utc::now_unix_seconds()` / `nowUnixSeconds()`). The Rust module is the only
code that names the `slh-dsa` crate; TS uses `node:crypto` (OpenSSL 3.5) and no npm dependency.

## Control-plane API bodies

The `/api/v1` request and response bodies (`docs/plans/phase3-shared-contracts.md` sections 6, 8
and 9; `docs/phase3/management.md` for authentication, roles and status codes). They have no
`protocol` member: the path is versioned. Control-plane ids are UUIDv7. Times in these bodies are
`utcInstant`: RFC 3339 UTC with optional fractional seconds (`2026-12-03T10:05:00.123456Z`, as the
control plane's clock writes them); signed documents keep `utcSeconds`.

| Request                                                                      | Body → answer                                                                           |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `POST /api/v1/build-worker/lease`                                            | `build-lease-request` → `build-lease` or `204`                                          |
| `POST /api/v1/build-worker/builds/{id}/heartbeat`                            | `build-heartbeat-request` → `build-heartbeat-response`; `409` if the lease is lost      |
| `PUT /api/v1/build-worker/builds/{id}/blobs/{digest}`                        | the blob's bytes, lease token in the `x-eachform-lease-token` header → `204`            |
| `POST /api/v1/build-worker/builds/{id}/complete`                             | `build-complete-request` → `204` (an identical repeat `204`, a contradicting one `409`) |
| `POST /api/v1/apps/{app}/environments/{env}/contracts`                       | `contract-bundle` → `contract-registration`                                             |
| `POST /api/v1/apps/{app}/features/{feature}/drafts`                          | `source-bundle` → `draft-created`                                                       |
| `POST /api/v1/apps/{app}/features/{feature}/drafts/{revision}/builds`        | `build-request` → `build-created`                                                       |
| `GET /api/v1/builds/{id}`                                                    | → `build-status`                                                                        |
| `POST /api/v1/builds/{id}/approve`                                           | `approve-request` → `signed-envelope` (`eachform/artifact`)                             |
| `PUT /api/v1/apps/{app}/environments/{env}/installations/{tenant}/{feature}` | `installation-request` → `installation-state`                                           |
| `POST …/installations/{tenant}/{feature}/disable` and `/rollback`            | `installation-change-request` → `installation-state`                                    |
| `GET /api/v1/runtime/snapshots/latest`                                       | → `runtime-sync-response` with `ETag: "<snapshot envelope digest>"`, `304`, or `404`    |
| `GET /api/v1/runtime/artifacts/{digest}`                                     | → `signed-envelope` (`eachform/artifact`), newest 10 generations only                   |
| `GET /api/v1/runtime/blobs/{digest}`                                         | → the blob's bytes, newest 10 generations only                                          |
| `POST /api/v1/runtime/ack`                                                   | `runtime-ack` → `204`                                                                   |

**Builds.** The worker uploads every artifact file and the build report as blobs first, then
completes with the descriptor (when the build succeeded) and a reference to the report blob
(`{digest, size}` of its exact bytes); the descriptor's `build.report` must be the same reference.
The lease token is a secret: the worker sends it in the body (heartbeat, completion) or the
`x-eachform-lease-token` header (blob uploads) and never logs it. `build-status` carries
`artifactDigest` (only when `succeeded`) and the `build-report` document, each absent or `null`
until the build has them.

**Installations.** `installation-state` is the control plane's view of one installation: desired
`state` (`enabled` or `disabled`), the artifact digest and version, grants and collections, the
artifact a rollback returns to (`previousArtifact`, or `null`), and what runtimes last
acknowledged (`observed`, each member `null` until then).

## Local installation config

Each installation lists the permissions (`grants`) and the storage collections (`collections`)
granted to it. `collections` is optional: absent or empty grants none, so every panel that reads
or saves a record is withheld for that tenant. The runtime refuses a configuration that grants a
collection the feature's `feature-storage` does not declare. `collectionOperations` (optional)
grants record operations per granted collection, required for pages over collections with an
access class (Page records).

`local-installation-config` (`eachform.local.json`) may pin the files it names: an optional
`contractDigest` next to `contract`, and an optional `manifestDigest` per feature source. Both
are protocol digests over the file's RFC 8785 canonical form (`digest_json` / `digestJson` of
the parsed file), so reformatting a file does not change them. The runtime refuses to load a
configuration whose contract or manifest does not match its pin. A pin is optional in v1; once
a deployment sets them, whoever writes bundles can no longer swap a manifest (or, through it, the
digests of the files it references) that the config writer approved.

## Runtime private API

The host server SDK calls the runtime over HTTP/1.1 with JSON bodies, on loopback or a private
network. The base path is `/v1`. Browsers never reach it: the host's same-origin route
(`slot-response`) is the only thing the browser sees.

| Endpoint                      | Auth   | Request body                | `200` body                                        |
| ----------------------------- | ------ | --------------------------- | ------------------------------------------------- |
| `POST /v1/evaluate-guard`     | signed | `guard-envelope`            | `evaluation-outcome`                              |
| `POST /v1/resolve-slot`       | signed | `slot-request`              | `slot-resolution`                                 |
| `POST /v1/resolve-navigation` | signed | `navigation-request`        | `navigation-resolution`                           |
| `POST /v1/resolve-page`       | signed | `page-request`              | `page-resolution`                                 |
| `GET /v1/installation-index`  | signed | none                        | `signed-envelope` (`eachform/installation-index`) |
| `POST /v1/guard-readiness`    | signed | `{tenant, hook, challenge}` | `{"attestation": token}` (ADR-0021)               |
| `GET /v1/health`              | none   | none                        | `runtime-health`                                  |

- `installation-index` (Phase 3, managed mode) returns the active snapshot's signed index
  envelope as canonical JSON, also after its lease ended (the SDK checks `notAfter`). In local
  mode or before a snapshot is active it answers `404` `not_found`, with the response MAC like
  every answer to a verified request.

- **Attestations** (ADR-0021). Every evaluated `evaluate-guard` answer also carries
  `x-eachform-guard-attestation`: an evaluation receipt binding the instance, its boot, the
  generation, the guard set (`sha256:` of the sorted `{feature, artifact}` list the instance runs
  for the tenant and hook after kill-switch disables), the lease end, `issuedAt` (ms), the request
  body's sha256, the trace id and the outcome. `guard-readiness` answers a readiness attestation
  (identity, generation, guard set and its members, lease end, `killSwitchDeny`, the host's
  challenge of 32–128 lowercase hex) only for an active generation within its lease; otherwise
  `503` `snapshot_expired` / `state_unknown` (`400` `invalid_request` / `unknown_hook` for a bad
  body). A token is `v1.<base64url(canonical JSON)>.<hex HMAC-SHA256>` under
  HKDF-SHA256(salt `eachform/v1`, IKM runtime secret, info `eachform/v1/attestation`) over
  `eachform-attestation-v1\n` followed by the canonical JSON; vectors in
  `fixtures/attestation/vectors.json`. The response MAC still authenticates the answer; the token
  is what a host keeps and verifies again in its own transaction.

- `resolve-slot` serves the slot's panels for one tenant (Slot resolutions below). The host SDK
  calls it to render a slot and again before every form submit and button press, and never uses
  a tree the browser sent. The slot's action allowlist is host-side, so only the SDK checks it.
- Request bodies go through the validation stages above. The runtime reads at most the
  document's `maxBytes`.
- `200`: the request was evaluated. Evaluation failures are `unavailable` outcomes with status
  200: a context for another app or environment, an unknown hook or hook version, input that does
  not match the hook's schema (`invalid_input`), sandbox failures, and an evaluation that could not
  start within the hook budget (`timeout`). An empty install set is `allowed` (or `panels: []`),
  but only when the installation state is known.
- Every other status except `401` has the body `{"error": "<code>"}`, which never echoes request
  content:
  - `400` before the signature is checked: `query_not_allowed` (the API has no query parameters,
    and the query is not signed), `content_encoding_not_supported`, `body_too_large`,
    `invalid_content_length`, `body_unreadable`, `body_timeout`.
  - `400` after the signature verified: `invalid_envelope` (or `body_too_large` at the limits
    stage) for `evaluate-guard`; `invalid_slot_request`, `context_mismatch` (another app or
    environment), `unknown_slot`, `slot_version_mismatch` and `invalid_slot_context` for
    `resolve-slot`.
  - `503`: `installation_state_unknown` (no configuration loaded, or the last reload failed; for
    every tenant, never mapped to "nothing installed"), `replay_cache_full` (the nonce cache is
    full of live nonces), `timeout` (handling exceeded the runtime's backstop).
  - `404` `not_found` and `405` `method_not_allowed`, before authentication.
  - `421` `host_not_allowed` on `GET /v1/health` when the `Host` (or an absolute-form target)
    is missing or is not an IP literal, `localhost`, `*.localhost`, a single-label name or a
    name the operator allowed. A web page that rebinds its own DNS name to the runtime's address
    therefore cannot read health. Signed routes ignore `Host`: the signature authenticates them.
- Every response on a connection on which no request has yet passed the signature and nonce
  checks (health, `401`, `404`, `405`, `421` and the `400`s sent before the signature check)
  carries `Connection: close`, so only the host's signed connections are kept alive.
- `401` (empty body): any authentication failure. Every cause gives the same response.
- The SDK treats every non-200 response, a `200` without a valid response MAC ("Signed
  responses" below), a timeout or a transport error as `unavailable`, so a guarded operation
  fails closed. A slot that cannot be resolved renders no panels.

### Signed requests

Every request except `GET /v1/health` carries four headers. Each must appear exactly once and
match its pattern.

| Header                 | Value                                                                          |
| ---------------------- | ------------------------------------------------------------------------------ |
| `x-eachform-key-id`    | Key identifier, `^[a-z0-9-]{1,32}$`, so keys can be rotated                    |
| `x-eachform-timestamp` | Unix time in milliseconds, `^(0\|[1-9][0-9]{0,15})$`, at most 2^53 − 1         |
| `x-eachform-nonce`     | `^[0-9a-f]{32}$`: 128 bits from a cryptographically secure generator           |
| `x-eachform-signature` | `v1=` + lower-case hex HMAC-SHA256 of the string to sign (`^v1=[0-9a-f]{64}$`) |

The **string to sign** is these five fields, each followed by a line feed (`\n`, also after the
last one):

```text
METHOD\nPATH\nTIMESTAMP\nNONCE\nBODY_SHA256\n
```

| Field         | Rule                                                                                                                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `METHOD`      | The request method, `^[A-Z]{1,16}$`                                                                                                                                                       |
| `PATH`        | The request target's path exactly as sent, with no decoding or normalization: starts with `/`, RFC 3986 `pchar` and `/` only, well-formed `%XX`, at most 2048 bytes, no query or fragment |
| `TIMESTAMP`   | The `x-eachform-timestamp` value                                                                                                                                                          |
| `NONCE`       | The `x-eachform-nonce` value                                                                                                                                                              |
| `BODY_SHA256` | Lower-case hex SHA-256 of the raw body bytes as sent (no `Content-Encoding` in v1). Without a body: `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`                    |

Fields are validated before they are joined, so no field can carry a line feed into another
field's position. The body is hashed as bytes: re-serializing or canonicalizing it changes the
signature.

The runtime checks, in this order, and answers `401` with an empty body at the first failure:

1. All four headers are present once and match their patterns.
2. The key ID is known.
3. The timestamp is at most 30 s from the runtime's clock (`|timestamp − now| ≤ 30000`) and
   not older than the moment this runtime process started (the **start-time floor**). A previous
   process may already have accepted an older request and its nonce memory is gone, so after a
   restart a host whose clock runs behind can see `401`s for up to 30 s (fail closed).
4. The signature matches the string to sign rebuilt from the received request. The comparison is
   constant time.
5. The nonce was not seen before while its timestamp is still acceptable. The runtime keeps a
   nonce until `timestamp + 30 s`, the last moment step 3 would accept that timestamp; after
   that, step 3 alone refuses a replay. (This is equivalent to "not seen in the last 60 s" for
   every request step 3 accepts, and keeps a nonce about 30 s on average.) A nonce is recorded
   only after step 4 succeeds, so unauthenticated requests cannot fill the cache. The cache is
   bounded, and the runtime may partition it (it does, per key id and per tenant); when a
   partition is full the runtime answers `503` `replay_cache_full` instead of evicting live
   nonces. Replicas that share a key do not share nonces: give each replica its own key.

**Keys.** The runtime reads `EACHFORM_RUNTIME_KEYS` = `id:hexsecret[,id:hexsecret]` and refuses to
start if it is malformed: no whitespace, unique key IDs, secrets in lower-case hex of at least
32 bytes. It accepts every listed key; the SDK signs with one. To rotate, add the new key to the
runtime, switch the SDK, then remove the old key. Secrets are never logged, never echoed in
errors and never sent to browsers.

### Signed responses

The runtime authenticates every response it sends **after** a request passed steps 1–4 above
(signature verified), so the SDK can tell the runtime's answer from anything else that answers
on its address (a process that bound the port first, a DNS or hosts entry, a proxy, an on-path
peer). Two headers, each sent once:

| Header                          | Value                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------- |
| `x-eachform-key-id`             | The key ID the request was verified with                                        |
| `x-eachform-response-signature` | `v1=` + lower-case hex HMAC-SHA256 under the response key (`^v1=[0-9a-f]{64}$`) |

**Response key.** HKDF-SHA256 (RFC 5869) of the key's secret, computed once per key:

```text
K_resp = HKDF-SHA256(salt = "eachform/v1", IKM = secret, info = "eachform/v1/response", L = 32)
       = HMAC-SHA256(PRK, "eachform/v1/response" || 0x01),  PRK = HMAC-SHA256("eachform/v1", secret)
```

Salt and info are the ASCII bytes shown. The salt is fixed and public; it only separates this
protocol's keys from any other use of the same secret. The response key is never the raw secret
(which signs requests in v1), so a request signature and a response MAC never verify in each
other's place, independent of the string formats.

**Response string to sign.** The prefix line and eight fields, each followed by `\n` (also after
the last one):

```text
eachform-response-v1\nKEY_ID\nSTATUS\nMETHOD\nPATH\nTIMESTAMP\nNONCE\nBODY_SHA256\nRESPONSE_BODY_SHA256\n
```

| Field                    | Rule                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------- |
| `KEY_ID`                 | The key ID the request was verified with, `^[a-z0-9-]{1,32}$`                          |
| `STATUS`                 | The response status code in decimal, `100`–`599`                                       |
| `METHOD` … `BODY_SHA256` | The request's string-to-sign fields, exactly as in the request scheme above            |
| `RESPONSE_BODY_SHA256`   | Lower-case hex SHA-256 of the response body bytes exactly as sent (empty: `e3b0…b855`) |

Fields are validated as for requests before they are joined. The MAC binds the answer to one
request (its nonce, timestamp, path, method and body hash), so a recorded response, even a
genuine `allowed`, verifies for no other request: the SDK draws a fresh nonce per request and
needs no response cache. `STATUS` and `KEY_ID` are bound, so a 503 cannot be relabelled 200 and a
response cannot be relabelled to another key.

**Which responses carry it.**

- **Always** a response to a verified request: every `200`, the `400`s found after verification
  (an invalid document, a context for another app), and the `503`s (`replay_cache_full`,
  `installation_state_unknown`, `timeout`).
- **Never** a `401` (including a replayed nonce), and never the `400`s sent before the signature is
  checked (query string, `content-encoding`, an oversize or unreadable body). The runtime does not
  MAC anything about input it has not authenticated, so it is not a MAC oracle.
- **Never** `GET /v1/health`, a `404` for an unknown route, `405` or `421`, which are
  unauthenticated. (The `404` of `GET /v1/installation-index` answers a verified request and
  carries it.)

**Verification in the SDK.** Before it parses or trusts anything, the SDK reads the body under
its size limit, recomputes the string to sign from the request it sent (its own key ID, nonce,
timestamp, path and body hash) and the exact received body bytes, and compares the tag in
constant time. It also requires `x-eachform-key-id` to equal the key ID it signed with. A `200`
with a missing, malformed or wrong MAC is `unavailable` with the SDK-side kind
`unauthenticated_response` (never `allowed`, never a panel). Every other status still fails
closed whether or not it carries a valid MAC; a valid MAC only makes the runtime's error code
trustworthy in diagnostics. The `traceId` check stays as a consistency check.

**Reference implementations.** `eachform_protocol::signing` (Rust) and
`@eachform/protocol/signing` (TypeScript, Node only: a separate subpath export on `node:crypto`
that the main entry point never imports) provide the constants, `signingString`, `sign`,
`verify`, `bodySha256Hex`, `parseTimestamp`, `isTimestampFresh` and `parseRuntimeKeys`, and for
responses `ResponseKey::derive` / `deriveResponseKey`, `ResponseSigningInput::signing_string` /
`responseSigningString`, `sign_response` / `signResponse` and `verify_response` /
`verifyResponse` (constant time; a missing header is not valid). Both assert
`fixtures/signing/vectors.json`, whose expected values were computed with Python's `hashlib` and
`hmac` (and HKDF written by hand from RFC 5869, checked against its test cases): request sign
vectors, tampered requests and signatures, rejected inputs, the 30 s boundary and key-list
parsing; response keys, response sign vectors, tampered responses (each bound field, wrong key,
relabelled key, a MAC under the raw secret, a missing header, wrong prefixes) and rejected
response inputs. Nonce caching is the runtime's.

**Health.** `GET /v1/health` is unauthenticated and returns only `status`, `protocol`,
`installationState`, `runtimeVersion` and, when the state is `known`, `generation`. Its answer is
not MACed, so it is advisory: the SDK reports it for operators and never bases a decision on it.
A request with an unexpected `Host` gets `421` `host_not_allowed` instead. `runtimeVersion`
stays required in v1 (ADR-0005, Phase 2 additions).

## Canonical JSON and digests

Canonical JSON follows RFC 8785 (JCS). The digest is `sha256:<64 lower-case hex>` over the
canonical UTF-8 bytes. Use `canonical_json` / `digest_json` in Rust, or `canonicalize` /
`digestJson` in TS. Number formatting is described under JSON profile above.

## Changing the protocol

1. Edit `schemas/` or `documents.json`. If you add a schema file, also add it to `SCHEMA_FILES`
   in `crates/protocol/src/documents/schema_files.rs` and to `Document` in
   `crates/protocol/src/documents/mod.rs` (a test enforces this).
2. Run `mise run protocol:generate` to regenerate `packages/protocol/src/generated/`. `mise run
   check` fails on drift.
3. Update the Rust types in `crates/protocol/src/types/`. The round-trip test catches missing
   fields.
4. Add fixtures. For an invalid fixture, add its expected stage to `fixtures/expectations.json`.
   For a valid one, record its digest with `node packages/protocol/scripts/fixture-digests.ts`,
   then run `mise run fmt`.

## Known gaps

- Host schemas embedded in a contract bundle are checked against the 2020-12 meta-schema only.
  Nothing yet checks them for remote `$ref` or complexity. Their `pattern`s are compiled by
  backtracking engines (Ajv's `RegExp` in the host SDK, the `jsonschema` crate's default engine in
  the runtime) and run against browser-supplied slot contexts and inputs: they are host code, so a
  catastrophic one is the host's to avoid. Feature content never carries a regular expression
  (Feature storage, "No regular expressions").
- TS validation compiles validators at runtime with Ajv (`new Function`). Pages with a strict CSP
  would need Ajv standalone code generation.
