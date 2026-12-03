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
| `parse`    | parser      | I-JSON: valid UTF-8, no BOM, no lone surrogates, finite numbers             |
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
`digestJson` in TS.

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

- Duplicate member names are accepted. The last value wins in both languages, and this is pinned
  by `fixtures/raw/parse.json`. I-JSON forbids duplicates, so this must be fixed before signing.
- Host schemas embedded in a contract bundle are checked against the 2020-12 meta-schema only.
  Nothing yet checks them for remote `$ref` or complexity.
- TS validation compiles validators at runtime with Ajv (`new Function`). Pages with a strict CSP
  would need Ajv standalone code generation.
