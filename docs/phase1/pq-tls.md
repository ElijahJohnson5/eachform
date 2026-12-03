# H5: TLS 1.3 with post-quantum key exchange

Evidence for the TLS items of [ADR-0010](../adr/0010-cryptography-policy.md): TLS 1.3 only, and
X25519MLKEM768 (or pure ML-KEM) key exchange wherever we use TLS. Measured on 2026-12-02 on Linux
x86_64 (WSL2), branch `wp/h5-pq-tls`.

**Summary.** Every Node link (node-postgres with `@adaptive/server/tls`, an unconfigured Node 26
client, the server SDK's `https:` runtime client) and the management app's own process-wide rustls
provider negotiate **TLS 1.3 with X25519MLKEM768** against the local Postgres, and TLS 1.2,
plaintext and NIST-only clients are refused. Two links are held back by **Laravel Rust 0.1.4**,
which pins them to rustls's `ring` provider with no setting to change it: the management app's
database pool gets **TLS 1.3 with X25519** (classical), and its S3/SQS/SES clients would get
classical key exchange over TLS. That gap is also why the local Postgres keeps an `X25519`
fallback group and an **ECDSA P-256** certificate by default. ML-DSA certificates work for
Postgres, Node and rustls with aws-lc-rs.

## Versions

| Component                       | Version                                                           |
| ------------------------------- | ----------------------------------------------------------------- |
| Postgres server                 | `postgres:18.7-alpine`, OpenSSL 3.5.9 (`libssl3-3.5.9-r0`)        |
| Certificate issuer (`tls-init`) | `postgres:18.7-trixie`, OpenSSL 3.5.6 CLI                         |
| Node                            | 26.14.0, OpenSSL 3.5.9; node-postgres 8.23.1                      |
| rustls                          | 0.23.47; aws-lc-rs 1.18.1 (aws-lc-sys 0.45.0); ring 0.17.14       |
| sqlx                            | 0.9.1 (`tls-rustls-ring`, enabled by `laravel-rust-database`)     |
| Laravel Rust                    | 0.1.4                                                             |
| Host OpenSSL CLI                | 3.0.13 (no ML-KEM/ML-DSA; unused, hence the `tls-init` container) |

## What negotiates what

Local Postgres configuration (`infra/compose.yml`): `ssl = on`, `ssl_min_protocol_version` and
`ssl_max_protocol_version` = `TLSv1.3`, `ssl_groups = X25519MLKEM768:MLKEM1024:MLKEM768/X25519`
(Postgres 18 setting name verified with `SHOW ssl_groups`), `pg_hba.conf` with `hostssl` only.
The `/` is OpenSSL 3.5 tuple syntax: the server picks from the first tuple the client supports, so
any PQ-capable client gets a PQ group even if it prefers X25519.

| Link                                                     | Version | Group                | Server cert verified | Evidence                                                                                                    |
| -------------------------------------------------------- | ------- | -------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------- |
| node-postgres + `postgresTlsConfig()` → Postgres         | TLS 1.3 | X25519MLKEM768       | yes (ECDSA, ML-DSA)  | `tls:check`: `negotiatedTls(client.connection.stream)`, `pg_stat_ssl`                                       |
| node-postgres with only `sslmode=verify-full` in the URL | TLS 1.3 | X25519MLKEM768       | yes                  | `refapp:test` (56 tests) over TLS; same as an unconfigured Node 26 client in `tls:check`                    |
| Node client preferring `X25519:X25519MLKEM768`           | TLS 1.3 | X25519MLKEM768       | yes                  | `tls:check` (server tuple preference)                                                                       |
| Node client offering only `MLKEM1024` / `MLKEM768`       | TLS 1.3 | MLKEM1024 / MLKEM768 | yes                  | `tls:check`                                                                                                 |
| Management process provider (aws-lc-rs) → Postgres       | TLS 1.3 | X25519MLKEM768       | yes (ECDSA, ML-DSA)  | `apps/management/tests/tls.rs`; ML-DSA by probe (below)                                                     |
| Management database pool (sqlx, ring) → Postgres         | TLS 1.3 | **X25519**           | ECDSA only           | `tests/tls.rs`: `pg_stat_ssl` says TLSv1.3; ring has only X25519/P-256/P-384, pinned by a test              |
| Management S3 client (aws-smithy, ring) → SeaweedFS      | none    | n/a                  | n/a                  | local S3 is plain HTTP; with TLS it would be ring (classical) — gap below                                   |
| Server SDK `https:` runtime URL                          | TLS 1.3 | X25519MLKEM768       | yes (ECDSA, ML-DSA)  | `runtime-https.test.ts`: server allows only X25519MLKEM768; TLS 1.2 and classical servers are `unreachable` |
| Server SDK `http:` runtime URL (default)                 | none    | n/a                  | n/a                  | unchanged: loopback/private network, request and response MACs                                              |

Refusals (all in `tls:check`): a TLS 1.2 client gets alert 70 `protocol_version`; a client with
only `P-256:P-384` gets alert 40 `handshake_failure`; a plaintext TCP client gets `no pg_hba.conf
entry ... no encryption`. An X25519-only client is **accepted** while `ssl_groups` keeps the
`/X25519` tuple (management exception) and refused without it; the test reads the live
`ssl_groups` and asserts whichever applies.

Commands:

```sh
mise run infra:up
mise run tls:check            # Node, 11 checks
mise run management:test      # includes tests/tls.rs, 4 checks
mise run refapp:test          # reference app over TLS, unchanged code
# strict server and ML-DSA certificate (management:test fails by design, see below)
POSTGRES_TLS_CERT_ALG=mldsa65 POSTGRES_SSL_GROUPS=X25519MLKEM768:MLKEM1024:MLKEM768 mise run infra:up
mise run tls:check            # 11 passed (pure ML-KEM, X25519 now refused, ML-DSA-65 peer key)
```

## ML-DSA certificates

`infra/tls/dev-pki.sh` issues an ML-DSA-65 CA and leaf with OpenSSL 3.5 when
`POSTGRES_TLS_CERT_ALG=mldsa65` (also `mldsa44`, `mldsa87`).

| Component                                    | ML-DSA-65 certificate | How verified                                                                                                                                    |
| -------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Postgres 18.7 (OpenSSL 3.5.9) as server      | **works**             | starts, serves it; all `tls:check` handshakes succeed                                                                                           |
| Node 26.14 (OpenSSL 3.5.9) client, `pg`      | **works**             | `tls:check` with `mldsa65`: `authorized`, peer key `ml-dsa-65`; `tls.test.ts`/`runtime-https.test.ts` with in-memory ML-DSA-65 certificates     |
| rustls 0.23.47 + aws-lc-rs                   | **works**             | probe client (`builder_with_provider(aws_lc_rs)`, TLS 1.3, X25519MLKEM768) → TLSv1.3, X25519MLKEM768; webpki 0.103.17 lists ML_DSA_44/65/87     |
| rustls 0.23.47 + ring (sqlx in Laravel Rust) | **fails**             | `management:test` with `mldsa65`: `received fatal alert: HandshakeFailure` (ring offers no ML-DSA signature schemes, so the server cannot sign) |

**Result:** the dev default is a classical **ECDSA P-256** certificate, only because the management
app's sqlx is pinned to ring. The component that lacks support is **ring** (no ML-DSA, no ML-KEM),
reached through `laravel-rust-database` 0.1.4 enabling sqlx `tls-rustls-ring`. Postgres serves one
certificate, so the fallback applies to every client of that server. A certificate's signature only
has to resist forgery at handshake time (no harvest-now-decrypt-later exposure), so this is the
lower-risk half of the gap; the key exchange half (X25519 for the pool) is the one that matters for
recorded traffic.

## Gaps that need upstream support (Laravel Rust 0.1.4)

Documented rather than patched (CLAUDE.md: never patch the framework):

1. **Database pool on ring.** `laravel-rust-database` and `laravel-rust-core` depend on sqlx with
   `tls-rustls-ring`. In sqlx-core 0.9.1 `net/tls/tls_rustls.rs`, the ring provider is chosen
   whenever a ring feature is on, even if `tls-rustls-aws-lc-rs` is also enabled, and the config
   uses `with_safe_default_protocol_versions()` (TLS 1.2 and 1.3). Cargo features are additive, so
   the app cannot remove it. Effect: TLS 1.3 only because the server enforces it, X25519 key
   exchange, no ML-DSA. Needed upstream: a `tls-rustls-aws-lc-rs` option (or no TLS backend
   feature, so the app picks one).
2. **S3, SQS and SES clients on ring.** `laravel-rust-http` (`storage/s3.rs`), `laravel-rust-queue`
   (`queue/sqs.rs`) and `laravel-rust-notifications` (`mail/ses.rs`) build their HTTP client with
   `.tls_provider(Provider::Rustls(CryptoMode::Ring))`. aws-smithy-http-client 1.5.3 also offers
   `CryptoMode::AwsLc` (feature `rustls-aws-lc`) and a caller-supplied provider; needed upstream:
   use one of those. (Locally S3 is plain HTTP on loopback, so nothing negotiates today.)
3. **No TLS version knob** for the pool or those clients. The process-wide provider
   (`apps/management/src/tls.rs`) is restricted to TLS 1.3 suites and X25519MLKEM768 and covers
   every client that uses the process default (Laravel's HTTP client, Redis TLS).

`apps/management/tests/tls.rs::the_ring_provider_used_by_sqlx_can_only_negotiate_x25519` pins gap 1;
when it starts failing, drop the `/X25519` tuple from `ssl_groups` and switch the dev certificate
to ML-DSA.

`ring` therefore stays in the dependency tree (laravel-rust's own `rustls` dependency enables it
unconditionally, and sqlx/aws-smithy select it). It is no longer the process default.

## Build and CI requirements

- aws-lc-sys 0.45.0 compiles its C sources with the system C compiler through the `cc` crate. On
  Linux x86_64 it needs **no cmake, clang, Go or nasm** (verified on a host with only gcc; Cargo.lock
  gains `cmake` as a build-dependency crate, which is not invoked for this target). The ubuntu-24.04
  runners have gcc. A cold debug build of a crate with rustls + aws-lc-rs took about 10 s here.
- `cargo deny check` passes with no `deny.toml` change: aws-lc-rs is `ISC AND (Apache-2.0 OR ISC)`,
  aws-lc-sys `ISC AND (Apache-2.0 OR ISC) AND Apache-2.0 AND MIT AND BSD-3-Clause AND ...`, all in
  the allow list.
- CI's `management` job runs `mise run tls:check` after `management:test`.
- `infra:up` pulls one more image (`postgres:18.7-trixie`, used only by `tls-init`).

## The reference app

`apps/reference-field-service` already works over TLS with no code change: the `refapp:*` mise tasks
add `sslmode=verify-full&sslrootcert=<dev CA>` to `DATABASE_URL`, node-postgres verifies the
certificate, and Node 26's OpenSSL 3.5 defaults negotiate TLS 1.3 + X25519MLKEM768. To make the
client enforce the policy itself (refuse TLS 1.2 and classical groups even against a misconfigured
server), the app's `pg` pools should take their settings from `postgresTlsConfig`:

```ts
// src/server/db/client.ts
import { postgresTlsConfig } from '@adaptive/server/tls';
const pool = new Pool({ ...postgresTlsConfig(databaseUrl()), max: 10 });

// src/test/global-setup.ts
const pool = new Pool({ ...postgresTlsConfig(url), max: 1 });
```

`postgresTlsConfig` must be spread (not passed as `ssl` next to a URL that still has `sslmode`),
because node-postgres lets TLS parameters in `connectionString` replace the `ssl` option. It
accepts `sslmode` only as `verify-full` or absent and turns `sslrootcert` into `ssl.ca`. The app
needs `"@adaptive/server": "workspace:*"` and the same `@adaptive/source` resolution it uses for
the root export (the `./tls` subpath has the same conditions).
