# P3-P: SLH-DSA signing spike

Evidence for the signature items of [ADR-0010](../adr/0010-cryptography-policy.md): which SLH-DSA
(FIPS 205) parameter set and Rust crate sign and verify Phase 3 artifacts, snapshots and
installation indexes, and whether Node (`node:crypto`, OpenSSL 3.5) interoperates. Measured on
2026-12-03 on Linux x86_64 (WSL2, kernel 6.18.58.1, AMD Ryzen 7 9800X3D, 8 cores), branch
`wp/p3p-protocol-signing`.

**Summary.** SLH-DSA is viable. We use **SLH-DSA-SHA2-128s** through RustCrypto's
**`slh-dsa` 0.2.0-rc.5** (pinned exactly), with a FIPS 205 context string equal to the payload
type. Both candidate Rust crates pass every NIST ACVP vector we ran for the parameter sets we
measured. Node 26.14 generates, signs and verifies SLH-DSA with a context string, and signatures
verify in both directions. A SHA2-128s signature is 7,856 bytes, the public key 32 bytes. Signing
takes about 110 ms in Rust and 180 ms in Node, and verifying about 0.11 to 0.19 ms. ML-DSA (the
ADR-0010 fallback) is not needed.

## Versions

| Component              | Version                                                                          |
| ---------------------- | -------------------------------------------------------------------------------- |
| Rust                   | 1.100.1 (`rust-toolchain.toml`), release profile, `lto = "thin"`, 1 CGU          |
| `slh-dsa` (RustCrypto) | 0.2.0-rc.5 (sha2 0.11.3, sha3 0.11.0, hmac 0.13.0, signature 3.0.0)              |
| `fips205`              | 0.5.0 (sha2 0.10.9, sha3 0.10.9, rand_core 0.6.4)                                |
| `aws-lc-rs`            | 1.18.1 (already in the tree): ML-DSA-44/65/87 only, **no SLH-DSA**               |
| `pqcrypto-sphincsplus` | 0.7.2: "SPHINCS+" (pre-FIPS naming), C sources behind FFI; not evaluated further |
| Node                   | 26.14.0, OpenSSL 3.5.9                                                           |
| NIST vectors           | ACVP-Server `c719d09ba78c58c8a2083f0967c23fafb2e088bc` (2026-12-01)              |

## FIPS 205 conformance (NIST ACVP vectors)

Neither crate ships the NIST signature vectors in its published package (`fips205` keeps only the
keyGen file; `slh-dsa` ships no tests), so the spike downloaded the official ACVP-Server
`internalProjection.json` files for SLH-DSA keyGen, sigGen and sigVer at the commit above
(sha256 `37e3005b…8592`, `88ebee9d…3347`, `fc63f098…2d0`) and ran them against both crates
through their public APIs. Pre-hash (HashSLH-DSA) groups were skipped: we never pre-hash.

| Crate                | Parameter set      | keyGen | sigGen (pure and internal, deterministic and hedged) | sigVer (incl. 6 rejection reasons) |
| -------------------- | ------------------ | ------ | ---------------------------------------------------- | ---------------------------------- |
| `slh-dsa` 0.2.0-rc.5 | SLH-DSA-SHA2-128s  | 10/10  | 28/28                                                | 28/28                              |
| `fips205` 0.5.0      | SLH-DSA-SHA2-128s  | 10/10  | 28/28                                                | 28/28                              |
| `slh-dsa` 0.2.0-rc.5 | SLH-DSA-SHA2-128f  | 10/10  | 28/28                                                | 28/28                              |
| `fips205` 0.5.0      | SLH-DSA-SHA2-128f  | 10/10  | 28/28                                                | 28/28                              |
| `slh-dsa` 0.2.0-rc.5 | SLH-DSA-SHA2-192s  | 10/10  | 28/28                                                | 28/28                              |
| `fips205` 0.5.0      | SLH-DSA-SHA2-192s  | 10/10  | 28/28                                                | 28/28                              |
| `slh-dsa` 0.2.0-rc.5 | SLH-DSA-SHAKE-128s | 10/10  | 28/28                                                | 28/28                              |
| `fips205` 0.5.0      | SLH-DSA-SHAKE-128s | 10/10  | 28/28                                                | 28/28                              |

The sigVer rejections cover a modified message, modified `R`, `SIG_FORS` and `SIG_HT`, and a
signature one byte too short or too long. A subset for SHA2-128s (every keyGen case, two
deterministic and two hedged sigGen cases with contexts of 0 to 255 bytes, and one sigVer case per
reason) is committed as `protocol/fixtures/signatures/acvp-slh-dsa-sha2-128s.json`. The protocol
crate's tests run it against `slh-dsa` on every `mise run check`, and the TS tests run the sigVer
cases against Node, so a dependency bump that breaks conformance fails CI.

## Sizes and timings

Mean of 5 signatures (20 for the `f` sets) over a 2 KiB message with the 30-byte context
`adaptive/installation-snapshot`, hedged signing, and 200 verifications. One core, release build.

| Implementation       | Parameter set      | Public key | Private key | Signature | Key generation | Sign      | Verify   |
| -------------------- | ------------------ | ---------- | ----------- | --------- | -------------- | --------- | -------- |
| `slh-dsa` 0.2.0-rc.5 | SLH-DSA-SHA2-128s  | 32 B       | 64 B        | 7,856 B   | 14.3 ms        | 109.0 ms  | 0.112 ms |
| `fips205` 0.5.0      | SLH-DSA-SHA2-128s  | 32 B       | 64 B        | 7,856 B   | 25.7 ms        | 221.4 ms  | 0.186 ms |
| Node 26.14 (OpenSSL) | SLH-DSA-SHA2-128s  | 32 B       | 64 B        | 7,856 B   | 25.8 ms        | 179.8 ms  | 0.182 ms |
| `slh-dsa` 0.2.0-rc.5 | SLH-DSA-SHA2-128f  | 32 B       | 64 B        | 17,088 B  | 0.22 ms        | 5.3 ms    | 0.323 ms |
| `fips205` 0.5.0      | SLH-DSA-SHA2-128f  | 32 B       | 64 B        | 17,088 B  | 0.37 ms        | 9.2 ms    | 0.533 ms |
| Node 26.14 (OpenSSL) | SLH-DSA-SHA2-128f  | 32 B       | 64 B        | 17,088 B  | 0.43 ms        | 8.8 ms    | 0.512 ms |
| `slh-dsa` 0.2.0-rc.5 | SLH-DSA-SHA2-192s  | 48 B       | 96 B        | 16,224 B  | 21.4 ms        | 216.4 ms  | 0.205 ms |
| `fips205` 0.5.0      | SLH-DSA-SHA2-192s  | 48 B       | 96 B        | 16,224 B  | 41.1 ms        | 465.4 ms  | 0.352 ms |
| Node 26.14 (OpenSSL) | SLH-DSA-SHA2-192s  | 48 B       | 96 B        | 16,224 B  | 36.5 ms        | 373.5 ms  | 0.375 ms |
| `slh-dsa` 0.2.0-rc.5 | SLH-DSA-SHAKE-128s | 32 B       | 64 B        | 7,856 B   | 139.6 ms       | 1042.1 ms | 0.912 ms |
| `fips205` 0.5.0      | SLH-DSA-SHAKE-128s | 32 B       | 64 B        | 7,856 B   | 128.6 ms       | 1114.1 ms | 1.000 ms |
| Node 26.14 (OpenSSL) | SLH-DSA-SHAKE-128s | 32 B       | 64 B        | 7,856 B   | 65.6 ms        | 487.1 ms  | 0.495 ms |

In the signed envelope (base64url) a SHA2-128s signature takes 10,475 characters, so an envelope
with its key certificate carries about 21 KB of signatures.

## Node 26.14 (`node:crypto`, OpenSSL 3.5.9)

- `generateKeyPairSync('slh-dsa-sha2-128s')` works for all twelve parameter sets
  (`slh-dsa-sha2-128s`, …, `slh-dsa-shake-256f`), and so do `sign(null, message, key)` and
  `verify(null, message, key, signature)`.
- **Context strings:** `sign(null, message, { key, context })` and the same for `verify` take a
  FIPS 205 context. A wrong context fails verification. A context over 255 bytes throws
  `ERR_OUT_OF_RANGE`.
- **Key formats:** raw public keys import with
  `createPublicKey({ key, format: 'raw-public', asymmetricKeyType: 'slh-dsa-sha2-128s' })` and
  export with `export({ format: 'raw-public' })` (32 bytes). Private keys import and export as
  `raw-private` (64 bytes: `SK.seed || SK.prf || PK.seed || PK.root`) and as JWK
  (`{"kty": "AKP", "alg": "SLH-DSA-SHA2-128s", "pub", "priv"}`). A wrong-length raw public key is
  rejected (`ERR_INVALID_ARG_VALUE`). A raw private key whose `PK.root` does not match its seeds
  is **accepted**, so a verifier must never derive a public key from a private key file it did not
  check.
- Signing is **hedged** (randomized) and Node exposes no deterministic option. Verification is
  unaffected, but Node cannot reproduce deterministic test vectors; Rust generates those.
- `verify` returns `false` (it does not throw) for a signature of the wrong length.

## Interoperability

Each Rust crate generated a key and signed three messages (1, 1,001 and 2,001 bytes) with three
contexts (empty, `adaptive/installation-snapshot`, and 255 bytes of `0xff`), both deterministically
and hedged. Node generated its own keys and signed the same shapes.

| Direction                                     | Result (per crate and parameter set)                                                           |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Rust signs, Node verifies                     | 18/18 per key: 6 signatures verify, each fails with a changed context and with one flipped bit |
| Node signs, Rust verifies                     | 9/9 per key: 3 signatures verify, each fails with a changed context and with one flipped bit   |
| Rust private key imported into Node (JWK)     | Node signs with it and the Rust public key verifies                                            |
| Node private key (`raw-private`) used in Rust | Rust signs with it and the Node public key verifies                                            |
| `slh-dsa` and `fips205`, deterministic        | Byte-identical signatures (both match ACVP deterministic sigGen)                               |

All four parameter sets, both crates. The committed fixtures keep proving this: the envelope
vectors in `protocol/fixtures/signatures/` are signed in Rust and verified by both languages, and
one of them is signed by Node and verified by Rust.

## Choice

**Parameter set: SLH-DSA-SHA2-128s** (NIST security category 1).

- It has the smallest signature (7,856 bytes) and the fastest verification. Verification is
  what runtimes and SDKs do; signing happens only when a publisher approves an artifact and when
  the control plane publishes or reissues a snapshot generation.
- 110 to 180 ms per signature is fine at that rate. With a 24 h lease and reissue before
  expiry, a busy control plane signs a few snapshots and indexes per environment per day.
- The SHA-2 sets are 5 to 10 times faster than SHAKE in the Rust crates here (SHA-NI), and 2.7 times
  faster in OpenSSL.
- 128f trades a 2.2× larger signature and 3× slower verification for faster signing, which we
  do not need. 192s (category 3) doubles signature size and signing time. Category 1 matches
  the 128-bit post-quantum margin ADR-0010 sets for our symmetric primitives.

**Context string: the payload type** (for example `adaptive/installation-snapshot`), as the
draft contracts proposed if both stacks support one. They do. The signed message keeps its own
domain separation prefix too (`adaptive-signature-v1\n<payloadType>\n<canonical payload>`), so a
future KMS or HSM signer without context support could sign the prefixed message with an empty
context under a new `alg` value. Hash-SLH-DSA (pre-hashing) is not used.

**Signing mode:** Rust signs **hedged** (fresh randomness from the OS) in production. Tests and
fixture generation sign **deterministically**, so the committed vectors are reproducible
byte for byte. Both verify the same way.

**Crate: RustCrypto `slh-dsa` 0.2.0-rc.5**, pinned with `=`, default features off, `alloc` and
`zeroize` on.

| Criterion              | `slh-dsa` 0.2.0-rc.5                                                                                                                          | `fips205` 0.5.0                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| FIPS 205 (ACVP, above) | pass                                                                                                                                          | pass                                                                                                             |
| Maintenance            | RustCrypto `signatures` repository (several maintainers, same project as our `sha2` and `hmac`)                                               | One maintainer (IntegrityChain)                                                                                  |
| Release status         | Release candidate of 0.2; 0.1.0 predates the final FIPS 205 encoding                                                                          | Stable 0.5 API                                                                                                   |
| Audit                  | None known                                                                                                                                    | None known; documents `dudect` constant-time measurements                                                        |
| `unsafe` / C           | No `unsafe` in the crate; pure Rust (`zerocopy` derives, as in the rest of the tree)                                                          | `#![deny(unsafe_code)]`; pure Rust                                                                               |
| License (cargo-deny)   | Apache-2.0 OR MIT                                                                                                                             | MIT OR Apache-2.0                                                                                                |
| New crates in our tree | `slh-dsa`, `sha3` 0.11, `keccak` 0.2; everything else (sha2 0.11.3, hmac 0.13, digest 0.11, signature 3.0.0, rand_core 0.10) is already there | `fips205`, `sha3` 0.10, `keccak` 0.1, `rand_core` 0.6, `getrandom` 0.2 paths (second copies of the digest stack) |
| Speed (SHA2-128s sign) | 109 ms                                                                                                                                        | 221 ms                                                                                                           |
| Context strings        | `try_sign_with_context` / `try_verify_with_context`                                                                                           | `try_sign(msg, ctx, hedged)` / `verify(msg, sig, ctx)`                                                           |
| Deterministic / hedged | `opt_rand: None` = deterministic, `Some(rand)` = hedged                                                                                       | `hedged: bool`                                                                                                   |

We chose `slh-dsa` because it shares the hash stack we already ship and is twice as fast, and its
maintainers are the ones behind the digest crates we already trust. The risk is the release
candidate: its API can still change before 0.2.0. It is pinned exactly, used only inside
`adaptive_protocol::signature` (nothing else names it), and the ACVP subset runs in CI. `fips205`
produces byte-identical signatures and is the drop-in fallback if `slh-dsa` stalls or regresses.
Neither crate has had an independent audit; that is recorded as a residual risk.

## Reproducing

The spike harness lived in the scratchpad, outside the repository: a throwaway crate depending
on both crates (`slh-dsa = "=0.2.0-rc.5"`, `fips205 = { version = "=0.5.0", features =
["acvp-internal"] }`) and a Node script. Its commands and outputs:

```sh
# NIST vectors at a pinned commit (about 69 MB).
for d in keyGen sigGen sigVer; do
  curl -sS -o "$d.json" "https://raw.githubusercontent.com/usnistgov/ACVP-Server/c719d09ba78c58c8a2083f0967c23fafb2e088bc/gen-val/json-files/SLH-DSA-$d-FIPS205/internalProjection.json"
done
cargo +1.100.1 build --release            # the harness crate
p3p-spike acvp <vectors dir>              # 1 min 42 s: the conformance table above
p3p-spike bench                           # the Rust rows of the timing table
p3p-spike interop-gen <dir>               # Rust keys and signatures (JSON)
node node-interop.mjs <dir>               # verifies them, writes Node-signed ones, Node timings
p3p-spike interop-verify <dir>            # verifies Node's signatures
python3 -I trim-acvp.py <vectors dir> protocol/fixtures/signatures/acvp-slh-dsa-sha2-128s.json
```

The ACVP harness maps each test group to the crate APIs as follows: keyGen calls key generation
with `skSeed`, `skPrf` and `pkSeed`; sigGen with `preHash: "pure"` signs `message` under
`context` (deterministic groups with no randomness, the others with `additionalRandomness`);
`signatureInterface: "internal"` groups call `slh_sign_internal`; sigVer compares the verify
result with `testPassed`.

## Debug builds

Unoptimized, one SLH-DSA-SHA2-128s signature took 4.8 s and a key generation 0.65 s in the test
profile (verification 5 ms). The root `Cargo.toml` therefore builds `adaptive-protocol` (where
`slh-dsa`'s generics are instantiated), `slh-dsa`, `sha2` and `hybrid-array` at `opt-level = 2`
in the dev profile: 160 ms per signature and 21 ms per key generation.

## Keys and `adaptive-keytool`

An offline **root** key certifies **online** keys for a limited time and for some purposes; the
control plane signs with an online key and its certificate (`EnvelopeSigner`); runtimes and SDKs
trust only root public keys (`trust-root`). `crates/keytool` builds `adaptive-keytool`:

```sh
adaptive-keytool gen-root   --key-id root-2026a --out root.key.json --public root.pub.json
adaptive-keytool gen-key    --key-id online-2026-12a --out online.key.json --public online.pub.json
adaptive-keytool certify    --root root.key.json --key online.pub.json \
                            --purposes artifact,snapshot,index --days 90 --out online.cert.json
                            # or --not-before 2026-12-01T00:00:00Z --not-after 2027-03-01T00:00:00Z
adaptive-keytool trust-root --root root.pub.json [--root next-root.pub.json] --out trust-root.json
adaptive-keytool sign       --key online.key.json --certificate online.cert.json \
                            --type snapshot --payload snapshot.json --out snapshot.envelope.json
adaptive-keytool verify     --trust trust-root.json --type snapshot [--now T] snapshot.envelope.json
```

- Types are `artifact`, `snapshot`, `index` and `key-certificate` (`sign --type key-certificate`
  takes no `--certificate`: the key is a root). `verify` prints the payload type, the object and
  envelope digests and the signing key and root, or `invalid: <error code>` with exit code 1.
  Usage errors exit with 2.
- Private key files are created with mode 0600 and never over an existing file, and every command
  that reads one refuses it when group or others can access it. `trust-root` accepts public key
  files only. Nothing secret is printed.
- **Rotation:** add the new root's public key to every trust root first, certify online keys
  under it, then drop the old root. Online keys rotate by certifying a new key; certificates are
  short-lived (90 days by default here), so a lost online key ages out.

**Dev keys.** `mise run keys:dev` runs `crates/keytool/scripts/dev-keys.sh`: it creates
`target/dev-keys/` (mode 0700, gitignored) with `root.key.json`, `root.pub.json`,
`online.key.json`, `online.pub.json`, `online.cert.json` (90 days, all three purposes) and
`trust-root.json`. It keeps existing keys and renews the certificate when it no longer verifies
(expired, or a new root). Point the control plane at `online.key.json` and `online.cert.json`
(`EnvelopeSigner::from_files`), and runtimes and SDKs at `trust-root.json`. These are dev keys:
production roots are generated offline and online keys belong in a KMS or HSM (a `Signer`
implementation).
