# Local infrastructure

`mise run infra:up` starts the compose stack in `compose.yml`: Postgres 18 on
`127.0.0.1:${POSTGRES_PORT:-54320}` and SeaweedFS (S3) on `127.0.0.1:${S3_PORT:-8333}`. Data lives
in `infra/data/` (ignored by git). `infra:down` stops it; `infra:reset` deletes the data. The
runtime sidecar override is described in [runtime/README.md](runtime/README.md).

The whole managed-mode stack (management web, queue worker and scheduler, the build worker, a
managed runtime and the reference app) runs on top of it with `mise run stack:managed`, as
processes built from this checkout ([docs/phase3/managed-stack.md](../docs/phase3/managed-stack.md)).

## The local stack for provider engineers (`eachform dev --local`)

[compose.local.yml](compose.local.yml) is the same stack from images, for an app outside this
repository ([ADR-0034](../docs/adr/0034-local-stack-images.md)). It does not use `compose.yml`,
its data dir or its ports: every app gets its own compose project (`eachform-local-<hash>`), named
volumes, and state in the app's `.eachform/stack/` (0700, gitignored). Only the Console
(`127.0.0.1:8790`, `EACHFORM_LOCAL_CONSOLE_PORT`) and the runtime (`dev.runtimePort`) are
published. The CLI generates every secret and key on first run; nothing generated is committed.

| Image                | Dockerfile                                         | Runs as                                                                                                             |
| -------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| management           | [management/Dockerfile](management/Dockerfile)     | web (`serve`), `queue:work`, `schedule:work`, `migrate --force` (one-shot), `eachform:seed-dev`, `eachform-keytool` |
| build-worker service | same file, `--target build-worker-service`         | the build worker daemon (+ Docker CLI)                                                                              |
| build toolchain      | [build-worker/Dockerfile](build-worker/Dockerfile) | one offline container per build                                                                                     |
| runtime              | [runtime/Dockerfile](runtime/Dockerfile)           | the runtime sidecar in managed mode                                                                                 |

All bases are pinned by digest; Rust compiles inside Docker with `CARGO_BUILD_JOBS` jobs (build
arg, default 4) and shares the cargo registry and `target` cache mounts between the management
and runtime builds. `mise run devkit:pack` builds all four into the dev kit (`images/`, `runtime/`)
with the compose bundle (`local/`); `eachform dev trust` pins them and `eachform dev --local`
loads only what Docker lacks, after checking each archive against its pin.

```sh
# the images on their own (one at a time: the Rust builds are heavy)
docker buildx build -f infra/management/Dockerfile --target management -t eachform-management:dev --load .
docker buildx build -f infra/management/Dockerfile --target build-worker-service -t eachform-build-worker-service:dev --load .
```

**Development only.** Seeded users share the public password `password`, the services talk plain
HTTP on a private network, and the build worker mounts the Docker socket, which is root on that
machine. Postgres still accepts only TLS 1.3 with the ML-KEM hybrid groups (the same
`tls/dev-pki.sh`, `postgres/pg_hba.conf` and server settings as `compose.yml`).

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
