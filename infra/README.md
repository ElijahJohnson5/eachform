# Local infrastructure

`mise run infra:up` starts the compose stack in `compose.yml`: Postgres 18 on
`127.0.0.1:${POSTGRES_PORT:-54320}` and SeaweedFS (S3) on `127.0.0.1:${S3_PORT:-8333}`. Data lives
in `infra/data/` (ignored by git). `infra:down` stops it; `infra:reset` deletes the data. The
runtime sidecar override is described in [runtime/README.md](runtime/README.md).

The whole managed-mode stack (management web, queue worker and scheduler, the build worker, a
managed runtime and the reference app) runs on top of it with `mise run stack:managed`; why that is
processes rather than a compose file (no management image yet, and the build worker's Docker
socket) is in [docs/phase3/managed-stack.md](../docs/phase3/managed-stack.md).

## Postgres over TLS 1.3 with post-quantum key exchange

Postgres accepts TCP connections **only over TLS 1.3** ([ADR-0010](../docs/adr/0010-cryptography-policy.md);
evidence in [docs/phase1/pq-tls.md](../docs/phase1/pq-tls.md)).

- **Certificates.** The one-shot `tls-init` service runs [tls/dev-pki.sh](tls/dev-pki.sh) before
  Postgres starts. It issues a dev CA and a server certificate for `localhost`, `127.0.0.1`, `::1`
  and `postgres` into `infra/data/tls/postgres/` with OpenSSL 3.5, and discards the CA's private
  key. They are reissued when they are about to expire or the algorithm changes; `infra:up` then
  reloads Postgres. Nothing here is ever committed.
- **Clients trust `infra/data/tls/postgres/ca.crt`.** mise exports it as `PGSSLROOTCERT` (sqlx and
  psql read that as their CA) and the mise database URLs add
  `?sslmode=verify-full&sslrootcert=$PGSSLROOTCERT`. Node code should use
  `postgresTlsConfig(url)` from `@eachform/server/tls`.
- **Server settings** (`compose.yml`): `ssl_min_protocol_version` and `ssl_max_protocol_version`
  `TLSv1.3`, `ssl_groups` from `POSTGRES_SSL_GROUPS`, `pg_hba.conf` with `hostssl` only. Inside the
  container the Unix socket stays open without TLS for the healthcheck and `init-databases.sh`.

| Setting (repo-root `.env`) | Default                                    | Meaning                                                                                                                                                                                                             |
| -------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POSTGRES_SSL_GROUPS`      | `X25519MLKEM768:MLKEM1024:MLKEM768/X25519` | Key exchange groups in OpenSSL 3.5 tuple syntax: a post-quantum group whenever the client has one. `/X25519` is only for the management app (Laravel Rust's sqlx uses ring); drop it for a post-quantum-only server |
| `POSTGRES_TLS_CERT_ALG`    | `ecdsa-p256`                               | Certificate algorithm: `ecdsa-p256`, or `mldsa44`/`mldsa65`/`mldsa87`. ML-DSA works with Node and rustls+aws-lc-rs but not with the management app's database pool (ring)                                           |

Check it with `mise run tls:check` (Node: negotiated version and group, refusals) and
`mise run management:test` (includes `apps/management/tests/tls.rs`).

```sh
# post-quantum-only server with an ML-DSA certificate (the management app cannot connect)
POSTGRES_SSL_GROUPS=X25519MLKEM768:MLKEM1024:MLKEM768 POSTGRES_TLS_CERT_ALG=mldsa65 mise run infra:up
mise run tls:check
```

The local S3 store is plain HTTP on loopback.
