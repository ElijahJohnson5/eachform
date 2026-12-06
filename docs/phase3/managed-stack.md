# The managed-mode stack (P3-E)

**Date:** 2026-12-03 · **Branch:** `wp/p3e-exit-gate` · **Spec:** §3, §10, §14 Phase 3 ·
**Code:** `tests/e2e/src/managed/` · **Tasks:** `stack:managed`, `e2e:managed`, `stack:binaries`

Everything Phase 3 adds, running together on one machine: the control plane, the build plane, a
runtime sidecar in managed mode and a host app that integrates it. Local mode
(`adaptive.local.json`, `mise run refapp:runtime:up`) is unchanged and still what `mise run e2e`
uses.

| Piece                  | Process                                                                      | Talks to                                    |
| ---------------------- | ---------------------------------------------------------------------------- | ------------------------------------------- |
| Management web         | `target/debug/management serve --port $MANAGEMENT_PORT`                      | Postgres (control DB), S3                   |
| Queue worker           | `management queue:work`: publishes signed snapshot generations (outbox jobs) | Postgres, S3, the online signing key        |
| Scheduler              | `management schedule:work`: outbox sweep, lease reissue, build-lease expiry  | Postgres, S3, the online signing key        |
| Build worker           | `target/debug/adaptive-build-worker run`: one Docker container per build     | management `/api/v1/build-worker/*`, Docker |
| Runtime (managed)      | `target/debug/adaptive-runtime serve --control-plane …` on `$RUNTIME_PORT`   | management `/api/v1/runtime/*` (pull, ack)  |
| Reference app          | `next start` of the built app on the port of `$APP_ORIGIN`                   | the runtime (signed HTTP), its own Postgres |
| Postgres, S3 (compose) | `mise run infra:up`                                                          |                                             |

The supervisor is `tests/e2e/src/managed/stack.ts` (`ManagedStack`). `mise run stack:managed`
runs it in the foreground (`main.ts`); the Phase 3 exit-gate e2e runs the same class and stops
and restarts pieces of it.

## Run it

```sh
mise run infra:up                 # Postgres + S3 (COMPOSE_PROJECT_NAME, ports from .env)
mise run build-worker:image       # once: the pinned build image (adaptive-build-worker:dev)
mise run refapp:seed              # once: the reference app's demo data
mise run stack:managed            # builds everything, then runs the stack until Ctrl-C
```

`stack:managed` first runs `ts:refapp` (`next build`), `ts:management` (the UI's Vite build),
`keys:dev` (SLH-DSA dev keys in `target/dev-keys/`, idempotent), `refapp:migrate` and
`stack:binaries` (`cargo build` of management, the runtime and the build worker). Then it:

1. migrates the control database (`CONTROL_DATABASE_URL`) and runs `adaptive:seed-dev`
   (organization `acme`, users `{owner,engineer,publisher,viewer}@acme.test` with password
   `password`, app `fieldservice`, test environment `development`, tenants `tenant-a`/`tenant-b`,
   fresh tokens). Tokens are written to `target/managed-stack/secrets/*-token` (0600 in a 0700
   directory) and never printed. `cli-token` is the owner's, with every CLI scope, so one token
   registers and activates (`eachform contracts sync`); `engineer-token` and `publisher-token`
   keep the two roles apart;
2. starts management (web, queue worker, scheduler) with the dev signing key, certificate and
   trust root, the build worker, the runtime and the reference app with
   `ADAPTIVE_TRUST_ROOT`/`ADAPTIVE_ENVIRONMENT_ID` set (the installation-index bypass);
3. prints the URLs, where the CLI tokens are and how to start with the CLI.

| Setting (`.env`)        | Used for                                                                        |
| ----------------------- | ------------------------------------------------------------------------------- |
| `MANAGEMENT_PORT`       | management web (default 8000)                                                   |
| `RUNTIME_PORT`          | the runtime's private API (default 7171)                                        |
| `APP_ORIGIN`            | the reference app's origin; its port is the app's port                          |
| `ADAPTIVE_RUNTIME_KEYS` | the runtime accepts it; the app signs with its first entry                      |
| `APP_KEY`               | management sessions (`mise run bootstrap` writes one)                           |
| `STACK_POLL_INTERVAL`   | runtime poll interval in seconds (default 5)                                    |
| `STACK_LEASE_SECONDS`   | lease of the seeded environment (default 86 400; test environments accept ≥ 60) |
| `STACK_VERBOSE=1`       | also print every process's output                                               |

State lives in `target/managed-stack/`: `logs/<process>.log`, `secrets/`,
`runtime-cache/<environment id>/` (the runtime's verified cache; one per environment, because a
cache keeps the highest generation it ever activated as its replay floor and must not outlive a
recreated control database) and `adaptive.policy.json` (the local kill switch, valid and empty at
start: a missing or invalid file at start denies everything).

### The demo story by hand

```sh
export ADAPTIVE_API_URL=http://127.0.0.1:$MANAGEMENT_PORT
adaptive() { node --conditions=@adaptive/source packages/cli/src/bin.ts "$@"; }
S=target/managed-stack/secrets
# Register and activate the contract and catalog in one step, as the owner:
(cd apps/reference-field-service && EACHFORM_API_URL=$ADAPTIVE_API_URL EACHFORM_TOKEN="$(cat ../../$S/cli-token)" \
  node --conditions=@eachform/source ../../packages/cli/src/bin.ts contracts sync)
ADAPTIVE_TOKEN="$(cat $S/engineer-token)" adaptive feature push examples/features/installation-compliance --app fieldservice
ADAPTIVE_TOKEN="$(cat $S/engineer-token)" adaptive build start --app fieldservice --feature installation-compliance \
  --revision 1 --env development --wait
# approve in the UI as publisher@acme.test (Features → build → Approve: the dialog shows the digest), or:
ADAPTIVE_TOKEN="$(cat $S/publisher-token)" adaptive release approve <build> --digest <artifact> --trust-root target/dev-keys/trust-root.json
ADAPTIVE_TOKEN="$(cat $S/publisher-token)" adaptive install tenant-a installation-compliance --app fieldservice \
  --env development --artifact <artifact> --grant jobs.read --grant inspections.write --collection inspections
curl -s http://127.0.0.1:$RUNTIME_PORT/v1/health   # {"mode":"managed","state":"active","generation":2,…}
```

The management UI's environment page then shows the runtime's ack (active / desired generation,
last error, kill switch) and the installations page desired against acknowledged state. The
reference app shows the inspection panel for Acme (`tech1@acme.test`, password
`field-service-demo`). Kill switch: edit `target/managed-stack/adaptive.policy.json` (re-read
within 2 s). Management outage: Ctrl-C and start only the runtime and the app again, or stop the
`management` processes by pid (`logs/` names them).

## The Phase 3 exit gate

```sh
mise run infra:up && mise run e2e:browsers   # once
mise run e2e:managed                         # tests/e2e/src/phase3.e2e.ts
E2E_VERBOSE=1 mise run e2e:managed           # also print every process's output
```

`e2e:managed` recreates its own control database (`adaptive_control_e2e`, through the
`adaptive_control_test` role, which may create databases), resets the reference app's
`fieldservice_test` database, uses free ports and `target/e2e-managed/` for state and logs, and
starts the stack with a 1 s poll interval. Between the runtime and management it puts a
pass-through proxy it controls (`src/managed/proxy.ts`), the one test-only piece: it forwards
everything unchanged and drops connections while management is down, and scenario h uses it to
tamper with a snapshot on the wire. Don't run it alongside `mise run e2e` or `refapp:test` (same
app database). The scenarios and their results are in
[integration-report.md](integration-report.md).

`mise run e2e` does not run it: the managed suite needs Docker (real builds), takes minutes
(a real lease must run out, and the runtime backs off while management is down), and the local
suite is the fast check of the host integration. Both are exit gates; run both before a merge
that touches the runtime, management, the SDK or the reference app.

## Why processes, not a compose file

- **Management has no image yet.** Building one (Rust release build plus the Vite assets) is
  deployment work for a later phase; the dev binary and `public/build` are what the other
  `management:*` tasks use too.
- **The build worker needs the Docker daemon.** It starts one container per build through
  `docker run`. In compose that means mounting `/var/run/docker.sock` into the worker's
  container, which gives it root on the host: whoever controls the worker (or escapes a build
  into it) controls the machine. As a host process the risk is the same in kind (the user must be
  allowed to use Docker, which is root-equivalent), so run the worker on a dedicated build host or
  VM, never on a runtime or customer host, and give it nothing else: it holds no signing keys and
  no database credentials, only its `build:lease` token (`docs/phase3/build-worker.md`). A
  rootless Docker daemon or a VM per build would remove the root equivalence; not done yet.
- **The runtime can run in compose** (`infra/compose.runtime.yml`, image `adaptive-runtime:dev`):
  for managed mode, override its command with the managed flags, mount a writable volume owned by
  UID 65532 at the cache directory, and the credential and trust root read-only
  (`infra/runtime/README.md`, "Container"). The exit gate runs the binary so it can stop and
  restart it quickly; the Phase 1/2 suite already proves the container (`E2E_RUNTIME=compose`).

## Limitations

- Plain HTTP on loopback between all pieces (dev only). Production: TLS 1.3 with ML-KEM hybrid
  key exchange (ADR-0010; the runtime and CLI already refuse anything else for `https`).
- Dev signing keys in `target/dev-keys/` (root key on disk, file signer). Production keeps the
  root offline and the online key in a KMS/HSM behind the `Signer` interface.
- The scheduler runs every minute and reissues at half the lease, so the shortest test lease
  (60 s) cannot be kept alive continuously: a 60 s generation can end before the next tick
  reissues it. Leases of at least a few minutes avoid that; the exit gate uses 60 s on purpose,
  to watch one run out.
