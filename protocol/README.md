# Protocol

The canonical wire protocol, as JSON Schema draft 2020-12. Rust (`crates/protocol`) and TypeScript
(`packages/protocol`) both validate against these files and assert the same fixtures. Versioning
rules are in `docs/adr/0005-protocol-versioning.md`.

## Layout

| Path                                                           | What                                                              |
| -------------------------------------------------------------- | ----------------------------------------------------------------- |
| `documents.json`                                               | Registry: document name → schema file + pre-parse limits          |
| `schemas/common.schema.json`                                   | Shared definitions (names, semver, digests, IDs, host context)    |
| `schemas/contract-bundle.schema.json`                          | Host contract bundle (spec §4.5)                                  |
| `schemas/feature-manifest.schema.json`                         | Feature manifest, canonical JSON form (spec §5.1)                 |
| `schemas/guard-envelope.schema.json`                           | Guard input envelope, host → runtime → guest (spec §5.2)          |
| `schemas/guard-result.schema.json`                             | Pure guard output, guest → runtime                                |
| `schemas/evaluation-outcome.schema.json`                       | Aggregated guard outcome, runtime → host SDK                      |
| `schemas/reference/job.beforeComplete@1.0.0.input.schema.json` | Reference app hook input (spec §12)                               |
| `fixtures/{valid,invalid}/<document>/*.json`                   | Conformance fixtures; `<document>` is the registry name           |
| `fixtures/expectations.json`                                   | Digest of each valid fixture; rejecting stage of each invalid one |
| `fixtures/guards/installation-compliance.json`                 | Expected guard result per `job.beforeComplete` envelope fixture   |
| `fixtures/raw/parse.json`                                      | Byte-exact parse vectors (BOM, bad UTF-8, surrogates, …) as hex   |
| `fixtures/canonical/rfc8785.json`                              | RFC 8785 canonicalization and number vectors                      |

## Validation stages and limits

Every inbound document goes through the same stages in both languages. A rejection reports the
stage name.

| Stage      | Where       | What                                                                        |
| ---------- | ----------- | --------------------------------------------------------------------------- |
| `limits`   | raw bytes   | Byte size and nesting depth, before parsing (so a parser never sees a bomb) |
| `parse`    | parser      | Strict I-JSON, including no duplicate member names (see JSON profile)       |
| `schema`   | JSON Schema | Types, `additionalProperties: false`, patterns, string/array/map bounds     |
| `semantic` | code        | Schema-key references, declared permissions, manifest `ui`/`logic` keys     |

| Document                         | Max bytes | Max depth |
| -------------------------------- | --------- | --------- |
| `contract-bundle`                | 1 MiB     | 64        |
| `feature-manifest`               | 64 KiB    | 16        |
| `guard-envelope`                 | 64 KiB    | 32        |
| `guard-result`                   | 16 KiB    | 4         |
| `evaluation-outcome`             | 64 KiB    | 8         |
| `job.beforeComplete@1.0.0.input` | 64 KiB    | 31        |

Depth counts nested arrays and objects. A top-level object has depth 1.

Name patterns (`schemas/common.schema.json`):

- Primitives and permissions: `^[a-z][a-z0-9]*(\.[a-z][A-Za-z0-9]*){1,7}$`, up to 128 characters.
  Examples: `job.details.sidebar`, `users.listSupervisors`.
- Feature IDs: kebab-case, up to 64 characters.
- Components: lowerCamelCase.
- Reason codes: `^[a-z0-9_.-]{1,64}$`.
- Versions: SemVer 2.0.0 without build metadata.
- Ranges: `1.2.3`, `^1.2.3`, `~1.2.3` or `>=1.2.3 <2.0.0`.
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

`message` appears in `guard-result` and in `evaluation-outcome` reasons. `description` appears in
contract bundles and feature manifests. The following characters stay allowed because ordinary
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

| Kind              | Meaning                                                                        |
| ----------------- | ------------------------------------------------------------------------------ |
| `timeout`         | Wall-clock deadline or instruction (fuel) budget exhausted                     |
| `trap`            | Guest trapped, threw, exited or touched a denied capability                    |
| `invalid_output`  | Guest output is not a valid `guard-result` (shape, size, reason code, message) |
| `limit_exceeded`  | Memory, kernel buffer or guard-count limit exceeded                            |
| `input_too_large` | Envelope over the byte or depth limit; rejected before execution               |
| `not_verified`    | Artifact, signature or installation could not be verified                      |
| `invalid_input`   | Envelope failed validation (parse, schema); fails closed, guest never runs     |
| `cancelled`       | The host or deadline owner cancelled the evaluation                            |

`invalid_input` and `cancelled` were added during Phase 0 integration (WP-B2), before any
deployment, because the sandbox produces them. `input_too_large`, `invalid_input`, `not_verified`
and `cancelled` may omit `unavailable.feature` when they concern the whole invocation.

## Canonical JSON and digests

Canonical JSON follows RFC 8785 (JCS). The digest is `sha256:<64 lower-case hex>` over the
canonical UTF-8 bytes. Use `canonical_json` / `digest_json` in Rust, or `canonicalize` /
`digestJson` in TS. Number formatting is described under JSON profile above.

## Changing the protocol

1. Edit `schemas/` or `documents.json`. If you add a schema file, also add it to `SCHEMA_FILES`
   and `Document` in `crates/protocol/src/documents.rs` (a test enforces this).
2. Run `mise run protocol:generate` to regenerate `packages/protocol/src/generated/`. `mise run
   check` fails on drift.
3. Update the Rust types in `crates/protocol/src/types.rs`. The round-trip test catches missing
   fields.
4. Add fixtures. For an invalid fixture, add its expected stage to `fixtures/expectations.json`.
   For a valid one, record its digest with `node packages/protocol/scripts/fixture-digests.ts`,
   then run `mise run fmt`.

## Known gaps

- Host schemas embedded in a contract bundle are checked against the 2020-12 meta-schema only.
  Nothing yet checks them for remote `$ref` or complexity.
- TS validation compiles validators at runtime with Ajv (`new Function`). Pages with a strict CSP
  would need Ajv standalone code generation.
