# ADR-0010: Cryptography policy: post-quantum where possible, no RSA/ECC in our protocols

- **Status:** accepted (2026-12-02). TLS items verified by H5 with recorded upstream gaps
  ([docs/phase1/pq-tls.md](../phase1/pq-tls.md)); signature items verified by P3-P
  ([docs/phase3/signing.md](../phase3/signing.md), 2026-12-03)
- **Date:** 2026-12-02
- **Spec refs:** §2 (signed, locally cached artifacts), §8 (private API auth), §10 (signed
  snapshots, key rotation), §11

## Context

The product owner asked to avoid RSA and elliptic-curve cryptography and to move to
post-quantum cryptography where possible. At the time of this decision:

- **Our own code** uses only symmetric primitives: SHA-256 digests, HMAC-SHA256 for SDK-to-runtime
  request signing, scrypt for passwords in the reference app, and (H4a) an HKDF-derived
  HMAC response MAC.
- **RSA and elliptic curves appear only through dependencies:** the management app's Laravel Rust
  S3 client uses rustls with the `ring` provider for TLS and `p256` for AWS SigV4a. SigV4a is
  unused; ordinary SigV4 is HMAC-SHA256.
- **Node 26.14** ships OpenSSL 3.5.9, which provides ML-KEM, ML-DSA and SLH-DSA. Its default
  minimum TLS version is still 1.2.
- **rustls 0.23** offers X25519MLKEM768 key exchange with the `aws-lc-rs` provider but not with
  `ring`.
- **Phase 3** needs signatures for artifacts and installation snapshots (spec §10). The usual
  choice, Ed25519, is elliptic-curve.

## Decision

1. **Symmetric cryptography for our own protocols.** Use SHA-256, HMAC-SHA256 with secrets of at
   least 256 bits, HKDF-SHA256 for key separation, and AES-256-GCM or ChaCha20-Poly1305 if a
   private link ever needs confidentiality. These primitives keep adequate security against
   quantum attackers (Grover's algorithm halves the effective strength, and 256-bit keys leave
   128 bits). The SDK-to-runtime link is authenticated in both directions by MACs, not by
   mTLS.
2. **Post-quantum signatures for artifacts and snapshots (Phase 3).** The default is
   **SLH-DSA (FIPS 205)**, which is hash-based. Its security rests only on the hash function,
   making it the most conservative choice. Its signatures are large (about 8–17 KB for the
   SHA2-128/192 "small" parameter sets), which is acceptable because artifacts and snapshots are
   signed rarely and verified once per activation. **ML-DSA (FIPS 204)** is the fallback where
   signature size or signing rate matters. Ed25519, ECDSA and RSA are not used for anything we
   sign.
   - **Parameter set (P3-P, 2026-12-03): SLH-DSA-SHA2-128s** (category 1): 7,856-byte
     signatures, 32-byte public keys, about 0.1 to 0.2 ms to verify and 110 to 180 ms to sign
     on the dev machine. Wire name `slh-dsa-sha2-128s`.
   - **Rust:** RustCrypto `slh-dsa` 0.2.0-rc.5, pinned exactly and used only inside
     `adaptive_protocol::signature`; `fips205` 0.5.0 is the byte-identical fallback. **Node:**
     `node:crypto` (OpenSSL 3.5), no npm dependency.
   - The FIPS 205 **context string is the payload type**, and the signed message also starts with
     a domain-separation prefix (`adaptive-signature-v1\n<payloadType>\n`). No pre-hashing.
     Production signing is hedged; fixtures are signed deterministically.
   - An offline **root** key signs short-lived certificates for **online** keys, one level deep;
     runtimes and SDKs trust only root public keys (`protocol/README.md`, Signatures).
   - **Certificate lifetime (H7, security review P3X-13):** a key certificate's validity window
     may not exceed **400 days**. `adaptive-keytool certify --days` refuses more, and every
     verifier (Rust and TS) refuses a longer certificate (`invalid_certificate`, at the semantic
     stage, even when the root signed it; `MAX_CERTIFICATE_LIFETIME_DAYS`), so a
     certificate made by other tooling cannot outlive the cap either. Artifacts installed across
     a rotation are re-signed under the new certificate (ADR-0008).
   - **Private key files are never echoed (H7, P3X-9):** key file errors name the file and the
     problem, never the value; JSON Schema errors on key files are redacted.
3. **TLS 1.3 only, with post-quantum key exchange, wherever TLS is unavoidable.** This covers
   links to Postgres, S3, a hosted control plane, and browsers to hosted pages.
   - **Version:** the minimum and maximum protocol version is TLS 1.3, with no 1.2 fallback.
   - **Key exchange:** X25519MLKEM768 (hybrid). Where both ends are ours and both stacks support
     it, pure ML-KEM (MLKEM768 or MLKEM1024) may be used. The hybrid group is the transition
     default because it stays secure as long as either component is unbroken.
   - **Certificates:** RSA or ECDSA from public CAs remain unavoidable for third-party endpoints
     until post-quantum certificates are generally available. For endpoints we operate, a
     private CA with ML-DSA certificates should be evaluated.
   - **Rust TLS:** use rustls with the `aws-lc-rs` provider, not `ring`, so post-quantum key
     exchange is available. The provider is installed explicitly at startup.
   - **Node TLS:** set `minVersion: 'TLSv1.3'` and a group list that prefers X25519MLKEM768.
4. **No new dependency** may add RSA or elliptic-curve use to our protocols. Transitive TLS
   stacks are allowed under item 3. `cargo deny` and review watch for new asymmetric
   cryptography crates.

## Alternatives considered

- **mTLS on the SDK-to-runtime link.** Rejected: it brings elliptic-curve key exchange and
  RSA/ECDSA certificates. A symmetric response MAC gives the needed integrity and freshness
  (boundary review finding 1).
- **Ed25519 for artifact signing.** Rejected: elliptic-curve, and not quantum-safe.
- **HMAC for artifact signing.** Rejected: every verifier could forge.
- **Pure ML-KEM for all TLS now.** Not yet: third-party services and common clients negotiate
  the hybrid group, and a pure group would break interoperability.

## Consequences

- Artifact signatures are kilobytes rather than 64 bytes. Snapshot manifests and caches must
  allow for this.
- The management app must switch its rustls provider to aws-lc-rs, which adds a C build
  dependency (aws-lc-sys), with license review under `cargo deny`. Laravel Rust's beta controls
  part of its TLS setup, so some settings may need upstream support. Any gaps are recorded,
  not hidden.
- TLS 1.2-only services cannot be used.

## Verification

| Claim                                                                                                                           | Confirmed or refuted by                                                                                                                                                                                                                                                                                                                                                                   | Status                                      |
| ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Our own code uses no RSA/ECC                                                                                                    | Source search plus `cargo tree` on 2026-12-02; dependency watch                                                                                                                                                                                                                                                                                                                           | confirmed                                   |
| SDK-to-runtime responses authenticated without asymmetric crypto                                                                | H4a response MAC (HKDF-SHA256 key, HMAC-SHA256): shared vectors in `protocol/fixtures/signing/vectors.json` pass in Rust and TS; `crates/runtime/tests/response_mac.rs`; SDK `guard.test.ts`, `review-boundary.test.ts` finding 1                                                                                                                                                         | confirmed                                   |
| Node clients negotiate TLS 1.3 with X25519MLKEM768 against local Postgres; TLS 1.2, plaintext and NIST-only clients are refused | H5 `mise run tls:check` (node-postgres via `@adaptive/server/tls`, unconfigured Node 26), `refapp:test` over TLS; [pq-tls.md](../phase1/pq-tls.md)                                                                                                                                                                                                                                        | confirmed                                   |
| The management app's process-wide rustls provider is aws-lc-rs, TLS 1.3 only, and negotiates X25519MLKEM768 with local Postgres | H5 `apps/management/tests/tls.rs` in `management:test`                                                                                                                                                                                                                                                                                                                                    | confirmed                                   |
| The management app's database pool and S3/SQS/SES clients use post-quantum key exchange                                         | H5: pool is TLS 1.3 (`pg_stat_ssl`) but X25519, because Laravel Rust 0.1.4 pins sqlx and the AWS clients to rustls+ring; pinned by a test. Needs upstream support                                                                                                                                                                                                                         | refuted (upstream gap)                      |
| The SDK's `https:` runtime client requires TLS 1.3 and X25519MLKEM768                                                           | H5 `runtime-https.test.ts`: TLS 1.2-only and classical-only servers are `unreachable`                                                                                                                                                                                                                                                                                                     | confirmed                                   |
| ML-DSA certificates for endpoints we operate                                                                                    | H5: Postgres 18.7, Node 26 (OpenSSL 3.5) and rustls+aws-lc-rs accept ML-DSA-65; rustls+ring (management pool) does not, so the dev default stays ECDSA P-256                                                                                                                                                                                                                              | evaluated; blocked by the same upstream gap |
| Local S3 over TLS 1.3 with X25519MLKEM768                                                                                       | Not done: SeaweedFS is plain HTTP on loopback, and the management S3 client would use ring                                                                                                                                                                                                                                                                                                | open                                        |
| Certificates longer than 400 days are refused by keytool and every verifier; key-file errors never contain key material         | shared fixtures `key-certificate/lifetime-400-days.json` (valid), `lifetime-over-400-days.json` and signature vector `certificate-lifetime-over-400-days` (Rust and TS); `crates/keytool/tests/review_phase3.rs` (P3X-9)                                                                                                                                                                  | confirmed (H7)                              |
| SLH-DSA sign and verify available in Node (OpenSSL 3.5) and a vetted Rust crate                                                 | P3-P spike ([signing.md](../phase3/signing.md)): NIST ACVP keyGen/sigGen/sigVer pass for `slh-dsa` 0.2.0-rc.5 and `fips205` 0.5.0 (SHA2-128s/128f/192s, SHAKE-128s); Node 26.14 signs and verifies with a context string; Rust and Node interoperate both ways. Shared envelope vectors (`protocol/fixtures/signatures/`) pass in Rust and TS. Neither crate has had an independent audit | confirmed                                   |
