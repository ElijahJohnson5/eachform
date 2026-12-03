# ADR-0005: Protocol versioning, schema identity and canonical form

- **Status:** tentative
- **Date:** 2026-12-02
- **Spec refs:** §3 (protocol row), §4.5, §5.1, §5.2, §8, §10, §17.4

## Context

Five parties exchange JSON across trust boundaries: the host SDK (TypeScript), the runtime
sidecar and build worker (Rust), the management app (Rust) and sandboxed guest code. The spec asks
for versioned JSON Schema with a pinned dialect, generated Rust and TS types, canonical JSON with a
stable digest, and cross-language fixtures (§3, §4.5). It also separates three kinds of version:
the protocol major, the semver that a host _claims_ for each contract primitive, and the feature
version (§10). Contracts are compared by digest, and a digest only detects change. It says nothing
about compatibility (§4.5).

Two things must stay true at once. Rust and TS must agree byte-for-byte on what is valid and on
the canonical bytes that get hashed and signed. And older receivers must fail closed on input they
do not understand.

## Decision

**Dialect.** Every schema declares `"$schema": "https://json-schema.org/draft/2020-12/schema"`.
Validators run offline: Ajv `Ajv2020` (strict mode) in TS, `jsonschema` with HTTP/file retrieval
compiled out in Rust. `format` is annotation-only in both. Patterns use ASCII classes only
(`[0-9]`, never `\d`), because Rust's `\d` matches all Unicode digits.

**Protocol major.** Each wire document carries the protocol major as an integer: `protocol`
(envelope, manifest) or `protocolVersion` (contract bundle, as named in spec §4.5). v1 schemas
accept only `1`. Both packages export `PROTOCOL_VERSION = 1`. A receiver rejects any other major.
There is no negotiation in v1.

**Schema identity.** `$id` = `https://adaptive.invalid/protocol/v<major>/<path>.schema.json`,
which mirrors the file layout under `protocol/schemas/`. The `.invalid` TLD (RFC 2606) can never
resolve, so no validator can be tricked into fetching a schema. When a real domain exists, the
host part changes in one place (it is not part of any wire payload). Reference-app schemas live
under `reference/` and are named with the hook version (`job.beforeComplete@1.0.0.input`).

**Strictness and compatibility within a major.** Every wire object is `additionalProperties:
false`. The consequence is that adding even an optional field breaks old receivers. Within a
major, the rules are:

- Changes must be backward compatible for messages that old producers send. New receivers accept
  everything old producers emit.
- A new optional field is rolled out receiver-first: every consumer gets the widened schema
  before any producer emits the field. The runtime and SDK must reject what they do not know. They
  must not ignore it.
- Removing or renaming a field, adding a required field, narrowing an enum, pattern or bound,
  or changing a meaning requires a new major with new `$id`s (`/v2/`). During a transition both
  majors are served side by side.

A receiver-side tightening is allowed within v1 when the rejected input was never valid under a
normative profile (I-JSON forbids duplicate member names), or before any producer is deployed.
H3 used this rule to reject duplicates and control, bidi and invisible format characters in
`message` and `description` without bumping `protocol`. After the first deployment, narrowing a
pattern for producer-visible fields follows the major-version rule above.

Whether to add a negotiated minor version (`protocolMinor`) for receiver-first rollout is left
open until we have a second producer in the field.

**Contract semver is a claim.** The `version` on each slot, resource, action, hook and component
is the host's declaration. The structural diff in Phase 4 verifies it against the actual schema
snapshot (§10). Feature manifests require primitives through a constrained range subset (`1.2.3`,
`^1.2.3`, `~1.2.3`, `>=a.b.c <x.y.z`), with no `||`, wildcards or open-ended ranges, so resolution
is the same in Rust and TS without a full node-semver port. Versions are SemVer 2.0.0 without
build metadata (it has no precedence, so two versions that differ only in build metadata would
collide). Each numeric part has at most 9 digits.

**Canonical form and digest.** The canonical bytes of a JSON document are RFC 8785 (JCS). The
digest is `sha256:` followed by 64 lower-case hex digits over those bytes. Non-JSON artifacts such
as WASM modules are hashed as raw bytes. Integers are capped at 2^53 − 1 by schema, so the
IEEE-754 number model of JCS never loses information. Every map in a contract bundle or manifest
is required, even when empty, so one logical document has exactly one canonical form.

**Validation pipeline.** Both languages run the same stages and report the same stage name:

1. `limits`: byte size and nesting depth on the raw bytes, before parsing. The limits are listed
   per document in `protocol/documents.json`. Examples: envelope 64 KiB / depth 32; guard result
   16 KiB / 4; contract bundle 1 MiB / 64.
2. `parse`: strict I-JSON. This rejects invalid UTF-8, a BOM, lone surrogates, non-finite
   numbers, trailing data and duplicate member names. The full JSON profile is in
   `protocol/README.md`.
3. `schema`: JSON Schema 2020-12 validation.
4. `semantic`: cross-references that schema cannot express, such as schema keys, declared
   permissions, and manifest `ui`/`logic` keys against `requires`.

String lengths, array sizes and property counts are enforced by the schema. Size and depth are
enforced before parsing.

**Phase 1 additions (P1-P, 2026-12-02).** Six documents joined v1 before any deployment:
`ui-tree`, `slot-request`, `slot-resolution`, `slot-response`, `local-installation-config` and
`runtime-health`. They are new document types on new endpoints, and no existing document changed
shape, so this is not a major bump. Three related questions were settled:

- The Phase 1 draft asked to make the slot `context` schema reference required. The contract
  bundle schema has required it since it was introduced, so nothing changed. A fixture now pins
  the requirement.
- Signed runtime requests carry their own scheme version, the `v1=` prefix of
  `x-adaptive-signature`, independent of the protocol major. A different MAC or string to sign
  becomes `v2=`, and a receiver may accept both while senders migrate. The string to sign has no
  protocol-major field because the signed body already carries it.
- Responses (`slot-resolution`, `slot-response`) have no `protocol` member, like
  `evaluation-outcome`: the receiver chose the endpoint, and the endpoint path carries the major
  (`/v1`). `runtime-health` does report `protocol`, so a probe can see which major the runtime
  speaks.

**Response MAC (H4a, 2026-12-02).** The boundary review (`docs/phase1/boundary-review.md`,
finding 1) showed that runtime responses were unauthenticated. v1 now adds a response MAC
(`protocol/README.md`, "Signed responses"): HMAC-SHA256 under
`K_resp = HKDF-SHA256(salt "adaptive/v1", secret, info "adaptive/v1/response", 32)` over
`adaptive-response-v1` plus the key id, status, the request's method, path, timestamp, nonce and
body hash, and the response body hash, in `x-adaptive-response-signature: v1=…`. Symmetric
primitives only (no RSA or elliptic curves, so not TLS). This is a v1 addition, not a major bump:
it adds response headers and changes no document. It is not optional, though: the SDK treats a
`200` without a valid MAC as `unavailable`, so the runtime must be upgraded with (or before) the
SDK. Nothing is deployed yet, so both ship together.

Decided with it:

- **The request key stays the raw secret in v1.** Key separation for requests (`K_req =
  HKDF(…, "adaptive/v1/request")`) is deferred to the next request-scheme version (`v2=`, with
  the next protocol major or any other request-string change, such as binding the key id).
  Rationale: the response direction already uses a derived key, so request and response tags are
  never under the same HMAC key; and the two strings are disjoint anyway (a request string starts
  with `^[A-Z]{1,16}\n`, a response string with `adaptive-response-v1\n`). Switching now would
  rewrite every request vector and the meaning of `v1=` for no security gain, while the SDK, the
  runtime and the reference app are changing in parallel.
- **The salt is a fixed public string, not empty.** Secrets are already ≥ 32 random bytes, so the
  salt adds no entropy; a fixed, versioned salt ties derived keys to this protocol and version.
- **Which responses are MACed.** Only answers to requests whose signature verified (200, later
  400s, 503s). Never 401 or a pre-verification 400, so the runtime never MACs anything about
  unauthenticated input. Health stays unauthenticated and advisory.
- **The SDK-side kind `unauthenticated_response` is not a protocol `UnavailableKind`.** The
  runtime can never produce it (it is the SDK's verdict on a response), so it lives in the SDK's
  `SdkUnavailableKind` with `source: 'sdk'`, and the `evaluation-outcome` schema is unchanged.

**Phase 2 additions (P2-P, 2026-12-03; aligned by P2-I).** Six documents joined v1, still before
any deployment: `feature-storage`, `feature-record`, `submit-request`, `submit-response`,
`submit-problem` and `action-audit-event`. Existing documents only widened: `ui-tree` gained
record sources and the `form`, `checkbox`, `input`, `select`, `list` and `button` nodes;
`slot-resolution` panels may carry record reads in `data` and optional `collections`, `forms` and
`actions`; `slot-response` `data` may hold a record or `null` for a record key;
`local-installation-config` gained two optional pins; `common` gained six definitions. No
`$id` changed and no producer-visible field was removed or narrowed, so this is not a major bump.
Receivers are upgraded first as usual: an older renderer refuses a tree with the new nodes and
drops that panel (fail closed). Decided with it:

- **Record schemas are a closed subset of 2020-12.** A collection's record schema may use only
  per-type keywords, closed objects and arrays with `items`, and no `$ref`, combinators or `null`
  type. Rust, Ajv strict mode and the compatibility check then agree by construction, and an
  embedded schema can never fetch or reference anything. Widening the subset later is additive.
- **Collection compatibility is strict.** A higher version may only add optional properties (and
  indexes on them), raise `maxRecordBytes` and change descriptions and `maxRecordsPerTenant`.
  Every other change, even a widened bound, is reported. Loosening a rule later only stops
  reporting something, so it needs no major.
- **One resolution endpoint for render and submit (P2-I).** P2-P first proposed a separate
  `resolve-panel` (`panel-request` → `panel-resolution`) for submits and kept record reads out
  of `slot-resolution`; the runtime work package (P2-C) extended `resolve-slot` instead. The
  integration kept P2-C's shape and dropped `resolve-panel`: a `slot-resolution` panel carries
  its record reads with ids substituted by the runtime (an id that is not a record id withholds
  the panel), and, only when non-empty, the declarations of the collections it uses, its forms
  (substituted `saveRecord`, `thenAction` name) and its actions with their contract versions.
  The submit route re-resolves the slot and picks the panel. One endpoint means one set of
  runtime checks and one document for the SDK and the fake runtime to agree on; Phase 1 panels
  serialize byte for byte as before, because the new members are omitted when empty. The cost
  is that collection declarations travel on every render of a Phase 2 panel; the runtime keeps
  the resolution within 512 KiB by dropping the last panels that do not fit, like the panel cap.
- **System fields stay outside the record body.** A record is `{id, version, createdAt,
  updatedAt, updatedBy, body}`, also where a record source binds in a slot response, so a body
  field can never shadow `version`, and a form's `expectedVersion` is the bound record's
  `version` (no separate per-form state).
- **The browser names triggers, never actions.** A form submit sends `formId`, a button press
  `buttonId` (buttons gained a required `id`, sharing one namespace with form ids). Action, input
  mapping and record come from the authoritative tree.
- **`runtimeVersion` stays required in `runtime-health`.** The health answer is unauthenticated,
  but the runtime now answers `421` to unexpected `Host` names, so a rebinding page cannot read
  it; only peers on the private network can, and they can fingerprint the runtime anyway. Making
  the member optional would give health two shapes for little gain, and operators and the SDK's
  diagnostics use it. If a deployment needs to hide it, a later version moves it behind a signed
  request; removing it from the unauthenticated body would then be a major change.
- **Digest pins in the local config are optional in v1.** `contractDigest` and `manifestDigest`
  are new optional members, so existing configs stay valid. Making them required is a later,
  receiver-first tightening.
- **The submit route's errors are protocol documents.** `submit-problem` fixes the RFC 9457 members
  and the `panel`, `current`, `errors` and `reasons` extensions, so the renderer can rely on them.
- **Audit events say why a call failed (P2-I).** The SDK hands `onAudit` an `action-audit-event`.
  Its outcome enum stays as P2-P wrote it; three optional members were added so the SDK's audit
  keeps what the host needs: `code` (the problem code: whether a `failed` call timed out, so its
  effect is unknown, hit an idempotency conflict or lost its storage), `durationMs` and
  `diagnosticId`. Optional members on a not yet deployed document are a widening.

## Alternatives considered

- **Unversioned `$id`s plus a `version` keyword.** Rejected: two incompatible schemas would share
  an identity, and registries cache by `$id`.
- **`urn:` `$id`s.** Rejected: URNs are not hierarchical, so the relative `$ref`s between schema
  files would not resolve.
- **Lenient receivers (ignore unknown fields).** Rejected for v1. A sandboxed guard result or a
  security context that silently drops fields is how authorization bugs hide. We prefer
  receiver-first rollout.
- **Sorted-keys JSON instead of JCS.** Rejected: number formatting differs between languages, and
  JCS is a standard with test vectors.
- **Full node-semver ranges.** Deferred. The Rust ecosystem has no exact port, and the subset
  covers the spec's examples.
- **typify-generated Rust types.** Rejected for now: no cross-file `$ref` by `$id`, partial
  2020-12 support, and unstable generated names. We hand-write serde types instead, and
  conformance tests catch any drift (see `crates/protocol/src/types.rs`).

## Consequences

- Rust and TS agree on validity and digests by construction and by test. Any divergence fails CI.
- Rolling out a new optional field takes two deploys (receivers first). This is deliberate.
- The `.invalid` host and the `protocol` / `protocolVersion` naming split are visible warts.
  Renaming either later is a major bump.
- Duplicate JSON member names are rejected at `parse` in both languages (H3). Rust uses a
  duplicate-checking `serde` visitor over `serde_json`'s parser. TS uses a small strict parser,
  because `JSON.parse` cannot report duplicates. So signing (Phase 3) can rely on one byte
  sequence having one meaning.
- Embedded host schemas are checked against the 2020-12 meta-schema only. Remote `$ref`s inside
  them, and their own size and complexity, are not policed yet.

## Verification

- `crates/protocol/tests/conformance.rs` and `packages/protocol/src/conformance.test.ts` run the
  same 615 fixtures (108 valid, 507 invalid) and 47 raw parse vectors (617 before P2-I dropped
  `panel-request` and `panel-resolution`; 330 before Phase 2 added eight documents; 189 and 44 before Phase 1 added six; 162 and 27 before H3 added duplicate-name,
  restricted-character and number-form cases). `crates/protocol/tests/compat.rs` and
  `packages/protocol/src/compat.test.ts` assert the same 26 collection-compatibility and 16
  tree-against-storage cases, and compile every fixture's record schemas (Rust meta-schema and
  offline build, Ajv strict mode). Digests are
  recorded by TS and reproduced by Rust, and 40 of 42 were also cross-checked with Python's
  `json` module during WP-C. Current result: all pass.
- `crates/protocol/tests/signing.rs` and `packages/protocol/src/signing.test.ts` assert the same
  signed-request vectors (`protocol/fixtures/signing/vectors.json`), computed with Python's
  `hmac`. Current result: all pass.
- The same files assert the response-MAC vectors (2 response keys, 6 sign, 32 verify and 20
  invalid-input cases), computed with Python's `hashlib`/`hmac` and a hand-written RFC 5869 HKDF
  (checked against RFC 5869 A.1 and A.3, which the Rust unit tests also assert). The TS side
  derives keys with `node:crypto` `hkdfSync`, the Rust side with its own HKDF over the `hmac`
  crate, so three implementations agree. Current result: all pass.
- `protocol/fixtures/canonical/rfc8785.json` holds the RFC 8785 vectors and the Appendix B number
  table, and both languages pass them.
- `mise run protocol:check` fails if the generated TS drifts from the schemas.
- Still unverified: receiver-first rollout across real deployments (Phase 3/4), and the
  compatibility classifier that checks semver claims (Phase 4).
