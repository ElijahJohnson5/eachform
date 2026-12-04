# ADR-0013: Rename protocol identifiers to Eachform in place

- **Status:** accepted
- **Date:** 2026-12-03
- **Spec refs:** §8 (credentials), protocol v1 (`protocol/README.md`)

## Context

The product is now Eachform. The first rename (M0/M1) kept every identifier that is signed, hashed
into a digest or stored, because changing one invalidates existing signatures, artifacts and data.
Those identifiers still carried the working name: schema `$id`s (`https://adaptive.invalid/…`),
signed payload types (`adaptive/installation-snapshot`, …), the signing and response prefixes and
HKDF labels, `x-adaptive-*` headers, `adp_*` token prefixes, the `adaptive/v1` storage key root
and storage schema/table/Redis names, guard bundler namespaces, `~/.config/adaptive` and the
`adaptive.local.json`/`adaptive.policy.json` file names. Nothing has been released: there are no
external hosts, runtimes, stored artifacts or issued credentials to keep compatible.

## Decision

Rename all of them to `eachform` inside protocol v1, without a version bump and without aliases.
Token prefixes become `efm_*` (same length as `adp_*`). Regenerate every derived fixture: the
Rust-signed vectors (`EACHFORM_WRITE_SIGNATURE_FIXTURES=1`), the Node-signed envelope, the
response-MAC vectors and the fixture digests. Applied migrations stay unchanged; forward migrations
rename what they created (management `2026_12_03_000009`, reference app `0006`). Historical
records under `docs/phase*`, `docs/plans`, `docs/spec` and `docs/adr` keep their wording.

## Alternatives considered

- **Bump to protocol v2.** Adds a second identity to support for no deployed v1 peer.
- **Keep the working name in protocol identifiers.** Leaves the product name split between the
  API and the wire format for good, and every later change would have to repeat the reasoning.

## Consequences

Any v1 artifact, signature, credential, stored feature record or CLI login made before this change
is invalid; local development databases and object storage must be recreated and CLI users must
log in again. After the first external release, identifiers like these change only with a
protocol version bump.

## Verification

`mise run check` (protocol, signature and signing vectors in Rust and TS), `management:test`,
`refapp:test`, `build-worker:test`, `e2e` and `e2e:managed` on the renamed tree. Results:
`docs/phase0/m0-m1-implementation-report.md`, "Protocol identifiers".
