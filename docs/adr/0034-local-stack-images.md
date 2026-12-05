# ADR-0034: Local stack images and `eachform dev --local`

- **Status:** proposed; implemented (E7-c). Seeding through `eachform:seed-dev --app` (E7-d)
- **Date:** 2026-12-05
- **Spec refs:** §3, §10, §14 Phase 4; docs/plans/adaptive-experience-plan.md §4.2, §12

## Context

A provider engineer integrating Eachform into their app needs the whole stack on their laptop:
Postgres, S3-compatible storage, management (web, queue worker, scheduler), the build worker and a
managed-mode runtime. Until now that existed only as processes built from this checkout
(`mise run stack:managed`, docs/phase3/managed-stack.md): no management image, a Rust toolchain
required, and a seeded org and tokens copied by hand. `eachform dev` (E7-b, ADR-0032) already runs
the runtime from a pinned dev kit, and refused `--local` with EF0403.

Constraints: crypto per ADR-0010 (TLS 1.3 with ML-KEM hybrid groups to Postgres; SLH-DSA snapshot
signatures); untrusted bytes stay away from Docker until checked against the app's pins; the
machine may already run the repository's shared infra on :54320/:8333; nothing generated may be
committed; the management app (Laravel Rust beta) must not be changed by this work package.

## Decision

1. **One management image, three roles.** `infra/management/Dockerfile` builds the frontend
   (pnpm, filtered workspace install), then `management`, `eachform-keytool` and
   `eachform-build-worker` in one Rust stage (shared registry and `target` cache mounts,
   `CARGO_BUILD_JOBS` build arg, default 4), onto `gcr.io/distroless/cc-debian13:nonroot`. Web
   (`serve`), queue (`queue:work`) and scheduler (`schedule:work`) are the same image with
   different commands; migrations run in a one-shot `migrate --force` service the others depend
   on. A second target, `build-worker-service`, is the worker daemon plus the Docker CLI. Every
   base is pinned by digest; healthcheck is busybox `wget` against `/up`.
2. **Compose for the stack, driven by the CLI.** `infra/compose.local.yml` (shipped in the kit
   under `local/`) holds Postgres (the same TLS script, `pg_hba.conf` and `ssl_*` settings as
   `infra/compose.yml`), SeaweedFS, the management roles, the build worker and the runtime. The
   CLI gives each app its own project name (`eachform-local-<sha256(realpath)[:12]>`), named
   volumes and a state dir `.eachform/stack/` (0700; files 0600). Only the Console
   (127.0.0.1:8790) and the runtime (127.0.0.1:`dev.runtimePort`) are published.
3. **Secrets and keys are generated locally on first run.** `APP_KEY`, database and S3 passwords
   (`secrets.json`), the runtime HMAC key, and the SLH-DSA root, online key, certificate and trust
   root (made by `eachform-keytool` from the management image, `--network none`, as the
   developer's uid). Nothing generated is committed (`.eachform/` is gitignored by `init`).
4. **Seeding without clicks, through the product's own actions.** One command in the
   management image (amended by E7-d; E7-c signed in to the Console over HTTP and posted its
   forms): `eachform:seed-dev --app <app> --environment <env> [--tenant <id>]
   [--runtime-credential] [--studio-broker] [--cli-token] [--build-worker] --json`. It refuses
   `APP_ENV=production`; creates, when missing, org `acme`, users
   `{owner,engineer,publisher,viewer}@acme.test` with the public password `password`, the app, a
   test environment and the dev tenant (mapped, Studio on), through the Console's actions as the
   seeded owner (validation, audit, hashed tokens); and prints one JSON line with the environment
   id and the tokens asked for. Each token it mints replaces the earlier live one of the same name,
   so the CLI asks only for what it lacks (all four on a new stack; a new CLI token when the stored
   one is dead; new environment and worker tokens when the environment is not the stored one). On
   a warm run nothing is seeded: the stored CLI token answers `/me` and the control plane's API
   shows the stored environment and the tenant in Studio. The Studio broker also has
   `guard-rollouts:report` (ADR-0021 amendment). The CLI writes no database rows itself. The CLI logs in to the local Console (asking first if that would replace
   another login), links `eachform.json` (`apiUrl`), syncs the contract and catalog, waits for the
   runtime to activate the signed snapshot, and writes `.eachform/dev.env` for the host.
5. **The kit carries the stack, pinned like the rest.** `mise run devkit:pack` adds
   `images/{management,build-worker-service,build-worker-toolchain}.tar` and the `local/` bundle
   (reproducible `docker buildx --output type=docker`, `SOURCE_DATE_EPOCH=0`, no provenance,
   rewritten timestamps). `eachform dev trust` records `pins.local` (each image's config digest,
   manifest digest and archive sha256; one digest over the `local/` files). `dev --local` checks
   the bundle, uses an image Docker already has under a pinned digest, and otherwise checks the
   archive's sha256 and the image inside before `docker load`. Compose sees our images only by
   tags the CLI derives from the verified IDs (`eachform-local/<name>:<id12>`, `pull_policy:
   never`).
6. **Precise stale-kit errors.** A kit or `node_modules` that no longer matches the pins fails
   with `EF0404` and names the commands: `mise run devkit:pack`, `eachform dev trust --kit`,
   `npm install <kit>/sdk/*.tgz`. A kit without the stack fails with `EF0405`; a stack failure
   with `EF0406` and the services' last log lines. `EF0403` is retired and stays reserved.
7. **The runtime image takes its local config as a command argument.** The runtime refuses
   `EACHFORM_LOCAL_CONFIG` together with `--control-plane`, and an empty variable still counts as
   set, so the image's default local config moved from `ENV` to `CMD ["serve", "--config", …]`.

## Alternatives considered

- **Seeding through the Console over HTTP** (E7-c's first version). No management change, but
  it depended on Console routes and Inertia props; replaced by `seed-dev --app` in E7-d.
- **A provisioning HTTP API in management.** Would need a token before there is one; a console
  command in the image needs none and cannot be reached from the network.
- **Writing the seed rows with SQL from the CLI.** Bypasses validation, authorization, audit and
  token hashing; rejected.
- **Images from a registry.** Faster cold start on a fresh machine, but no registry exists yet and
  the kit already ships archives verified by pins; a registry digest can replace the archive later
  with the same pins.
- **Build worker without the Docker socket** (rootless Docker, sysbox, Docker-in-Docker). More
  isolation, but either privileged containers or host setup we cannot assume on a laptop. Kept
  the socket, documented as root-equivalent and development-only.
- **Postgres without TLS inside the compose network.** Simpler, but ADR-0010 makes no exception
  for local stacks and the shared infra already proves the setup.

## Consequences

- A provider engineer runs `eachform dev --local` from their app with a kit and Docker, no Rust
  toolchain or checkout; `doctor` checks the control plane too. Cold start (images loaded, fresh
  volumes) about 32 s, warm restart about 18 s, re-run on a running stack about 8 s
  (docs/phase4/e7c-dev-images-evidence.md).
- The stack is **development only**: public seeded password, plain HTTP between services, Docker
  socket in the build worker, root signing key on disk. Every surface says so.
- Seeding depends on one console command and its JSON line, tested on both sides
  (`apps/management/tests/seed_dev.rs`, `packages/cli/src/dev-local-seed.test.ts`), not on the
  Console's routes or props.
- The kit grows by about 175 MB of archives (management 42 MB, worker 42 MB, toolchain 89 MB).
- Docker Desktop (macOS/Windows) is untested: the build worker's same-path bind mounts and socket
  group may need adjustments there.

## Verification

`packages/cli/src/dev-local.test.ts` and `dev-local-seed.test.ts` (pins, bundle and archive
checks, state and compose env, image loading against a fake Docker, the seed arguments, result
line and warm-run plan), `apps/management/tests/seed_dev.rs`; the outside-the-repo runs in
docs/phase4/e7d-cli-apis-evidence.md (seeding via `seed-dev --app`) and
docs/phase4/e7c-dev-images-evidence.md (fresh Next app,
kit SDK, `dev --local`, `doctor` 21 ok, Studio capabilities 200 for the tenant admin, Postgres TLS
1.3 with X25519MLKEM768 inside the stack).
