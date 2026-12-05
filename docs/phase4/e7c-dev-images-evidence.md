# E7-c evidence: local stack images and `eachform dev --local`

**Date:** 2026-12-05 · **Branch:** `wp/e7-dev-images` · **ADR:** [0034](../adr/0034-local-stack-images.md)
· **Machine:** WSL2 (Linux 6.18, 16 vCPU, 31 GiB), Docker Engine 29.8.0 (containerd image store),
buildx 0.37.1, Compose 5.5.1, Node 26.14.0, npm from Node.

What a provider engineer runs, from their own app outside this repository: `eachform dev --local`
brings up Postgres (TLS 1.3, ML-KEM hybrid), SeaweedFS, management (web, queue worker, scheduler),
the build worker and a managed-mode runtime from the dev kit's pinned images, seeds an org, app,
environment, Studio tenant and credentials, links `eachform.json`, syncs the contract and catalog,
and writes the host's settings. `eachform doctor` is green including the control-plane checks.

## Images

Built with `mise run devkit:pack` (`scripts/devkit-pack.ts` + `scripts/lib/devkit-images.ts`):
`docker buildx build --provenance=false --build-arg CARGO_BUILD_JOBS=4 … --output
type=docker,dest=…,rewrite-timestamp=true` with `SOURCE_DATE_EPOCH=0`, one image at a time. The
image IDs did not change across five packs of the same sources (reproducible).

| Image (kit archive)                                      | Image ID (config digest)                                                  | Manifest digest (containerd ID)                                           | Archive | In Docker |
| -------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------- | --------- |
| management (`images/management.tar`)                     | `sha256:1d419ec01eb3737fe5a467d8b3c4e31411760cb231cac4cf2a6f3a3e6088b347` | `sha256:7f956c38c4f398d1a0b148dc65e4a77d2fad96bdd459b58e248cc9bc59ba02a6` | 42.5 MB | 163 MB    |
| build-worker service (`images/build-worker-service.tar`) | `sha256:5ba280c9277e7a8028566256e6468b6596ec331b4c96e56c31e72ad30333f028` | `sha256:8915e2c6f502520ccf166722d74ea1b86ced6b97bb7798afb86a9e4b5db92364` | 41.9 MB | 150 MB    |
| build toolchain (`images/build-worker-toolchain.tar`)    | `sha256:be102fd5a89acb045c4e214a554f7d1bf7d7da2aeba99617314283915bb3d8b3` | `sha256:ac2d9cb0b0f95de4cbdb37057769a993743fe86220fd6aed2c24336fece866c8` | 89.2 MB | 345 MB    |
| runtime (`runtime/eachform-runtime-image.tar`)           | `sha256:c851ed378c6134f93ab531665eb0abc7b1cf9e281d0e2c777e4ea1e4b4da3f8b` | `sha256:7c0276828693db990d6c7675369868f178e23e6ee802b17b398e43543a50286a` | 21.8 MB | 86.7 MB   |

"In Docker" is `docker image ls` (unpacked, shared distroless base layers counted in each).

Bases, all pinned by digest:

| Stage                              | Image                                                                                                                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| management assets                  | `node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389` (+ pnpm 12.25.1 tarball by sha256)                                                                   |
| management / runtime Rust          | `rust:1.100.1-slim-trixie@sha256:391b75c3f92c9be38199a8c5b93a4e05394f1b33e288aac99f327706f918a578`                                                                                                      |
| layout, `wget` for the healthcheck | `busybox:1.37.0-musl@sha256:f6a95d611e0a8780fabdb2aec43e31275b2720dfefa3e41b16835bfc42454478`                                                                                                           |
| Docker CLI for the worker          | `docker:29.8.0-cli@sha256:eccaacfeed644c7de222ff047483568cb988dde95476fbaaf10ea2d04921bb66`                                                                                                             |
| final (all four)                   | `gcr.io/distroless/cc-debian13:nonroot@sha256:29ee70762214fe8190cea04ef1c0a84a8365879e047ce8f911ae5a5ab2355fa2`                                                                                         |
| toolchain fetch                    | `debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0`                                                                                                            |
| compose: Postgres                  | `postgres:18.7-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71`, TLS init `postgres:18.7-trixie@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328` |
| compose: S3                        | `chrislusf/seaweedfs:4.56@sha256:01e431db4f26c46be5c9a038e52931e7a067066b4d1fa3cbf08f720481f8466d`                                                                                                      |

Build times on this machine (another agent was compiling Rust at the same time; `CARGO_BUILD_JOBS=4`
inside Docker):

| Build                                                                    | Time                                                  |
| ------------------------------------------------------------------------ | ----------------------------------------------------- |
| management image, first build (warm cargo registry, cold `target` cache) | 5 min 55 s                                            |
| build-worker service target after it (shares the Rust stage)             | 3 s                                                   |
| `mise run devkit:pack`, all four images + SDK + fixtures, caches warm    | 15.9 s (runtime 2.7 s, local stack 12.0 s, SDK 0.8 s) |

The management and runtime Dockerfiles share the cargo registry and `/src/target` cache mounts,
so one image's Rust build warms the other's.

## Compose services and ports

`infra/compose.local.yml`, one project per app (`eachform-local-<sha256(realpath)[:12]>`, here
`eachform-local-ad92d99a1159`), its own network and volumes:

| Service                | Image                | Published                                        | Notes                                                                                 |
| ---------------------- | -------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `tls-init`             | postgres trixie      | —                                                | one-shot `infra/tls/dev-pki.sh` into the `pg-tls` volume, no network                  |
| `postgres`             | postgres alpine      | —                                                | TLS 1.3 only, `ssl_groups` `X25519MLKEM768:MLKEM1024:MLKEM768/X25519`, `hostssl` only |
| `objectstore`          | seaweedfs            | —                                                | S3 for artifacts and snapshots                                                        |
| `migrate`              | management           | —                                                | one-shot `migrate --force`                                                            |
| `management`           | management           | `127.0.0.1:8790` (`EACHFORM_LOCAL_CONSOLE_PORT`) | `serve`, healthcheck `wget /up`                                                       |
| `management-queue`     | management           | —                                                | `queue:work` (publishes snapshots)                                                    |
| `management-scheduler` | management           | —                                                | `schedule:work`                                                                       |
| `build-worker`         | build-worker service | —                                                | Docker socket (root-equivalent, dev only), build dirs at the same path as on the host |
| `runtime`              | runtime              | `127.0.0.1:${dev.runtimePort}` (here 7392)       | managed mode, `--poll-interval 2`                                                     |

Every service runs read-only, `cap_drop: ALL`, `no-new-privileges`, as the developer's uid
(management, worker, runtime) or the image's user. The shared `infra/compose.yml` stack
(`:54320`, `:8333`, `infra/data/`) was up throughout and untouched.

Postgres inside the stack, while it served the Console:

```text
$ docker exec eachform-local-ad92d99a1159-postgres-1 psql -U postgres -d postgres -Atc "select a.usename, s.ssl, s.version, s.cipher from pg_stat_ssl s join pg_stat_activity a using (pid) where a.usename like 'eachform%' group by 1,2,3,4; show ssl_min_protocol_version; show ssl_groups;"
eachform_control|t|TLSv1.3|TLS_AES_256_GCM_SHA384
TLSv1.3
X25519MLKEM768:MLKEM1024:MLKEM768/X25519

$ docker run --rm --network eachform-local-ad92d99a1159_stack --entrypoint sh postgres:18.7-trixie@sha256:64c8… -c '… openssl s_client -starttls postgres -connect postgres:5432 -tls1_3 -groups X25519MLKEM768 -brief …; … -tls1_2 …'
OpenSSL 3.5.9 29 Sep 2026 (Library: OpenSSL 3.5.9 29 Sep 2026)
Protocol version: TLSv1.3
Ciphersuite: TLS_AES_256_GCM_SHA384
Negotiated TLS1.3 group: X25519MLKEM768
…:error:0A00042E:SSL routines:ssl3_read_bytes:tlsv1 alert protocol version:…:SSL alert number 70
```

(The s_client verify errors are expected: it was not given the stack's CA. Management verifies it,
`sslmode=verify-full`. As with the shared infra, management's sqlx/ring client gets the `/X25519`
fallback group.)

## The seed and how the local user is authenticated (development only)

1. First run only: `docker compose … run --rm management eachform:seed-dev` (refuses
   `APP_ENV=production`; the stack runs `APP_ENV=local`). It creates org `acme` and the users
   `owner@acme.test`, `engineer@acme.test`, `publisher@acme.test`, `viewer@acme.test`, all with the
   **public** password `password`, and prints the platform build-worker token, which the CLI
   stores in `.eachform/stack/build-worker-token` (0600).
2. The CLI signs in to the Console as `owner@acme.test` (`POST /login`, Inertia JSON with the XSRF
   cookie and `Sec-Fetch-Site: same-origin`) and, only where missing: creates app `shop`
   (`POST /orgs/acme/applications`), environment `development` (`is_test`), maps tenant `acme`
   (`dev.tenant`) and opts it in to Studio; issues a runtime credential (`efm_r_…`), a Studio broker
   (`efm_sb_…`) and a CLI token (`efm_u_…`, scopes `contracts:write drafts:write builds:write
   releases:approve installations:write`, 365 days). Tokens are kept in `.eachform/stack/` (0600)
   and reused while they work; a new environment gets new ones.
3. The CLI is logged in to the local Console with that token (`~/.config/eachform/config.json`,
   asking first if that would replace a login to another control plane), and `eachform.json` gets
   `apiUrl: http://127.0.0.1:8790`.

Everything else generated on first run, in `.eachform/stack/` (0700) and never committed:
`secrets.json` (`APP_KEY`, Postgres superuser, control and runtime DB passwords, S3 secret),
`compose.env`, `keys/` (SLH-DSA root, online key, 90-day certificate, trust root, made by
`eachform-keytool` from the management image with `--network none`), the runtime cache, the build
dirs; and `.eachform/runtime-key` (the host↔runtime HMAC key) and `.eachform/dev.env`.

## The outside-the-repo run

`…/outside-e7c` is `/tmp/claude-1000/s/014283512035/scratchpad/outside-e7c`. The kit was copied
there from `target/eachform-devkit`; the app's npm resolves every `@eachform` package from the
kit's tarballs. The CLI's global config went to `$XDG_CONFIG_HOME=…/outside-e7c/config`, not the
real one. Commands after the first run ran with `env -i HOME PATH TERM` (see Known gaps: this
shell exported the repository's `.env`).

```text
$ npx --yes create-next-app@16.4.6 shop --ts --app --src-dir --no-tailwind --no-eslint \
    --no-react-compiler --import-alias '@/*' --use-npm --disable-git --no-agent-feedback --yes
Success! Created shop at …/outside-e7c/shop
[exit 0]

$ npm pkg set overrides.@eachform/protocol=file:../eachform-devkit/sdk/eachform-protocol-0.0.0.tgz \
    overrides.@eachform/server=file:../eachform-devkit/sdk/eachform-server-0.0.0.tgz \
    overrides.@eachform/authoring=file:../eachform-devkit/sdk/eachform-authoring-0.0.0.tgz
$ npm install ../eachform-devkit/sdk/eachform-server-0.0.0.tgz ../eachform-devkit/sdk/eachform-react-0.0.0.tgz \
    ../eachform-devkit/sdk/eachform-protocol-0.0.0.tgz
added 9 packages in 2s
$ npm install --save-dev ../eachform-devkit/sdk/eachform-cli-0.0.0.tgz ../eachform-devkit/sdk/eachform-authoring-0.0.0.tgz
added 9 packages in 5s

$ npx eachform --version
eachform 0.0.0 (protocol 1)
[exit 0]

$ npx eachform init --apply --app shop --env development
eachform init: Next.js App Router app (npm, routes in src/app/) in …/outside-e7c/shop

Files:
  + eachform.json                                project file: app, environment, server module, exports
  + src/eachform/server.ts                       your server module: fill in resolveUser
  + src/app/api/eachform/[...eachform]/route.ts  one route for slots, pages, forms and Studio
  ~ .gitignore                                   add .eachform/ (the local runtime key and settings)
Dependencies:
  npm install server-only

wrote eachform.json
wrote src/eachform/server.ts
wrote src/app/api/eachform/[...eachform]/route.ts
wrote .gitignore

Next:
  1. npm install server-only
  2. Fill in resolveUser in src/eachform/server.ts
  3. npx eachform link      pick the app and environment (logs in if needed)
  4. npx eachform dev       local runtime, synced with your dev environment
  5. npx eachform doctor    checks every part of the wiring
[exit 0]

$ npm install --no-audit --no-fund server-only@0.0.1

added 1 package in 346ms
[exit 0]
```

`resolveUser` filled in against a stand-in session store (`src/lib-session.ts`: cookie
`session=alice-token` is user `alice`, role `admin`, tenant `acme`), and `origin` and `dev` set:

```text
--- src/eachform/server.ts (resolveUser filled in)
import 'server-only';
import { createEachformServer, projectConfig } from '@eachform/server';
import { getSession } from '../lib-session';

// Eachform's server side (generated by `eachform init`). Fill in resolveUser, then run
// `npx eachform doctor`. App, environment and origin come from eachform.json (EACHFORM_APP,
// EACHFORM_ENVIRONMENT and APP_ORIGIN override them per deployment); the runtime connection
// from EACHFORM_RUNTIME_URL, _KEY_ID and _SECRET (`npx eachform dev` writes them for you).
export const eachform = createEachformServer({
  ...projectConfig(),

  // Who is signed in, from YOUR verified session: tenant (organization), user id and role.
  // Return null without a session. Never trust tenant or user ids the browser sends.
  resolveUser: async (request) => {
    const session = await getSession(request.headers.get('cookie'));
    return session ? { tenantId: session.orgId, id: session.userId, role: session.role } : null;
  },

  // Studio: tenant admins (role "admin") change the app for their organization.
  // Who may also publish a change live for their organization:
  studio: { canPublish: (user) => user.role === 'admin' },
});

--- eachform.json
{
  "$schema": "./node_modules/@eachform/cli/eachform.schema.json",
  "app": "shop",
  "environment": "development",
  "origin": "http://localhost:3927",
  "server": "src/eachform/server.ts",
  "exports": {
    "contract": "eachform/contract.json",
    "catalog": "eachform/catalog.json"
  },
  "dev": {
    "tenant": "acme",
    "runtimePort": 7392
  }
}

$ npx eachform check --write
wrote eachform/contract.json
wrote eachform/catalog.json
eachform check: src/eachform/server.ts against the committed exports
  ok     contract  eachform/contract.json  sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179
  ok     catalog   eachform/catalog.json  sha256:1dbc504b94985c60118b3ce78966fd25cefa724d6bc474da557e0bf87ec2019c
[exit 0]
```

`eachform dev trust` on the final kit (the pins it wrote into `eachform.json`):

```text
$ npx eachform dev trust
kit …/outside-e7c/eachform-devkit
  version 0.0.0, source e280e375d800572b07f8cd7ff10ac4ee7d7d2d3d (with uncommitted changes)
  runtime image sha256:c851ed378c6134f93ab531665eb0abc7b1cf9e281d0e2c777e4ea1e4b4da3f8b (linux/amd64), archive sha256:066a1a2731e56bf10d8a1c949dad9640bff0aed449840a8beecef37db911fc32
    built from rust:1.100.1-slim-trixie@sha256:391b75c3f92c9be38199a8c5b93a4e05394f1b33e288aac99f327706f918a578
    built from gcr.io/distroless/cc-debian13:nonroot@sha256:29ee70762214fe8190cea04ef1c0a84a8365879e047ce8f911ae5a5ab2355fa2
  @eachform/protocol sha256:091b33b7d88f7b6be5eb0715f24ebdf62a92423b0f9925e53fb48fdb128a05dd
  @eachform/server sha256:2c276c328201fccde338f6b70d15f09e793695166c6ff1aaff8dec675d68dafb
  @eachform/react sha256:0449a4f8063b2eff868e5ab9b1d571888ad90d44de0870f82752e6c6b405d674
  @eachform/authoring sha256:0d352eb6b3e2aa3bade9f70585a990a5523c315a21e5ac571763da68850c6099
  @eachform/cli sha256:f894a6d68790c0b33caa50e4cefcf5de18170b14e855f28a3411b497557d2d3e
  fixture inspection-panel-demo sha256:139c3d3aeb04dc52fd86803564d1478da737acb2999cfa9bcbeccf144db9f123
  local stack bundle sha256:23c79ead11166be00e62737947dd6b498042cf9169cf9abc7d7c0f6f0d5c1dbe
    management image sha256:1d419ec01eb3737fe5a467d8b3c4e31411760cb231cac4cf2a6f3a3e6088b347, archive sha256:c03dbc200aa1cb5f5de93f46f17a3132b319e95a2e58bf95d0b07fcfd5ebfd94
    buildWorker image sha256:5ba280c9277e7a8028566256e6468b6596ec331b4c96e56c31e72ad30333f028, archive sha256:f8d9e8caafd38ee3e7a8fc667c4e0ba8bd9b28e3af26feebd8d20931c7082f0f
    toolchain image sha256:be102fd5a89acb045c4e214a554f7d1bf7d7da2aeba99617314283915bb3d8b3, archive sha256:7c0164e6abb689ec2fb79fca5dd6996ef2addcd5a78c780dc3948b8a40e2e3d1
    runtime image sha256:c851ed378c6134f93ab531665eb0abc7b1cf9e281d0e2c777e4ea1e4b4da3f8b, archive sha256:066a1a2731e56bf10d8a1c949dad9640bff0aed449840a8beecef37db911fc32
replaced the pins with this kit in …/outside-e7c/shop/eachform.json. Review the change and commit it.
[exit 0]
```

### Stale kit

After `mise run devkit:pack` rebuilt the kit from a newer tree (a changed CLI tarball), first with
the old pins, then pinned but with the old CLI still in `node_modules`:

```text
--- the kit was rebuilt from the current tree (new CLI tarball); eachform.json still pins the old one

$ npx eachform dev --local
ok  exported the contract (sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179) from src/eachform/server.ts
error[EF0001]: refusing …/outside-e7c/eachform-devkit/sdk/eachform-cli-0.0.0.tgz: its sha256 is sha256:337557c580bc4c01df9bb700d4b6fe679264d59f7c0130426d794bfaca1141f7, but eachform.dev.json pins sha256:7ab4c3384dd962b0c63cd120bdcf80ea230a349a3996ab9265cca833dd2f6bb8 for @eachform/cli. The kit was changed or is a different one. Get the kit again from your Eachform provider; if you meant to switch to a new kit, review it and run `eachform dev trust`, then commit eachform.dev.json.
  fix: Read the message above; `eachform doctor` checks the whole setup.
[exit 1]
--- pinned, but node_modules still has the old CLI

$ npx eachform dev --local
ok  exported the contract (sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179) from src/eachform/server.ts
error[EF0404]: node_modules/@eachform/cli is not the pinned kit tarball (dist/dev-local.js differ). Either the kit is stale (built from e280e375d800 with uncommitted changes, older than your SDK): rebuild it from the Eachform checkout your SDK came from (mise run devkit:pack), then run eachform dev trust --kit <new kit>. Or node_modules is: install the SDK from the kit with npm install ../eachform-devkit/sdk/eachform-protocol-0.0.0.tgz ../eachform-devkit/sdk/eachform-server-0.0.0.tgz ../eachform-devkit/sdk/eachform-react-0.0.0.tgz ../eachform-devkit/sdk/eachform-authoring-0.0.0.tgz ../eachform-devkit/sdk/eachform-cli-0.0.0.tgz (npm ci when package-lock.json already names the kit).
  fix: Rebuild the kit from the Eachform checkout your SDK came from (`mise run devkit:pack`), run `eachform dev trust --kit <dir>`, install the SDK from that kit (`npm install <kit>/sdk/*.tgz`) and commit eachform.json.
[exit 1]
```

(The first message was `EF0001` and named `eachform.dev.json` in that run; it now carries `EF0404`
and names the project file, `packages/cli/src/devkit.ts`.)

### Start times

The final CLI, the kit's images removed from Docker by every tag and digest (the toolchain image
also serves the repository's own build-worker tests as `eachform-build-worker:dev`, so it stayed),
stack data purged:

```text
--- cold: no stack data, and the management, build-worker and runtime images not in Docker

$ npx eachform dev down --local --purge
stopped the local stack eachform-local-ad92d99a1159 and deleted its volumes
deleted .eachform/stack (keys, tokens, secrets, runtime cache)
[exit 0]
not in Docker: sha256:7f956c38c4f398d1a0b148dc65e4a77d2fad96bdd459b58e248cc9bc59ba02a6
not in Docker: sha256:8915e2c6f502520ccf166722d74ea1b86ced6b97bb7798afb86a9e4b5db92364
not in Docker: sha256:7c0276828693db990d6c7675369868f178e23e6ee802b17b398e43543a50286a
in Docker: sha256:ac2d9cb0b0f95de4cbdb37057769a993743fe86220fd6aed2c24336fece866c8

$ npx eachform dev --local
ok  exported the contract (sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179) from src/eachform/server.ts
ok  kit matches the pins in eachform.json (kit 0.0.0 (e280e375d800, uncommitted changes), local stack sha256:23c79ead1116…) (211 ms)
..  loading the management image from …/outside-e7c/eachform-devkit/images/management.tar
..  loading the buildWorker image from …/outside-e7c/eachform-devkit/images/build-worker-service.tar
..  loading the runtime image from …/outside-e7c/eachform-devkit/runtime/eachform-runtime-image.tar
ok  loaded management, buildWorker, runtime image(s) (4156 ms)
ok  generated the stack's SLH-DSA dev signing keys (3288 ms)
ok  control plane healthy: Postgres (TLS 1.3), object store, management web, queue, scheduler (http://127.0.0.1:8790) (13499 ms)
ok  seeded: shop/development, tenant acme (Studio on), credentials in .eachform/stack/ (2203 ms)
ok  build worker and runtime up (runtime on 127.0.0.1:7392, managed mode) (4269 ms)
logged in to http://127.0.0.1:8790 as owner@acme.test in acme (owner)
  token saved to …/outside-e7c/config/eachform/config.json (mode 0600)
ok  contract sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179 and catalog sha256:1dbc504b94985c60118b3ce78966fd25cefa724d6bc474da557e0bf87ec2019c active in shop/development (582 ms)
ok  runtime synced the signed snapshot (state active) (3289 ms)
host settings written to .eachform/dev.env (runtime, Studio broker; mode 0600)

Console:  http://127.0.0.1:8790  (owner@acme.test, password "password": a public dev password, local stack only)
App:      http://localhost:3927  (start it with the settings: node --env-file=.eachform/dev.env <your server>)
Studio:   http://localhost:3927/studio  (as a user your resolveUser returns with role admin, tenant acme)
CLI:      logged in to http://127.0.0.1:8790
Stop:     eachform dev down --local   (--purge also deletes the data and .eachform/stack)
Then:     eachform doctor
[exit 0, 32.1 s wall]
--- warm, the stack running

$ npx eachform dev --local
ok  exported the contract (sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179) from src/eachform/server.ts
ok  kit matches the pins in eachform.json (kit 0.0.0 (e280e375d800, uncommitted changes), local stack sha256:23c79ead1116…) (223 ms)
ok  local stack images already in Docker (467 ms)
ok  control plane healthy: Postgres (TLS 1.3), object store, management web, queue, scheduler (http://127.0.0.1:8790) (3621 ms)
ok  seeded: shop/development, tenant acme (Studio on), credentials in .eachform/stack/ (265 ms)
ok  build worker and runtime up (runtime on 127.0.0.1:7392, managed mode) (2893 ms)
logged in to http://127.0.0.1:8790 as owner@acme.test in acme (owner)
  token saved to …/outside-e7c/config/eachform/config.json (mode 0600)
ok  contract sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179 and catalog sha256:1dbc504b94985c60118b3ce78966fd25cefa724d6bc474da557e0bf87ec2019c active in shop/development (298 ms)
ok  runtime synced the signed snapshot (state active) (2 ms)
host settings written to .eachform/dev.env (runtime, Studio broker; mode 0600)

Console:  http://127.0.0.1:8790  (owner@acme.test, password "password": a public dev password, local stack only)
App:      http://localhost:3927  (start it with the settings: node --env-file=.eachform/dev.env <your server>)
Studio:   http://localhost:3927/studio  (as a user your resolveUser returns with role admin, tenant acme)
CLI:      logged in to http://127.0.0.1:8790
Stop:     eachform dev down --local   (--purge also deletes the data and .eachform/stack)
Then:     eachform doctor
[exit 0, 8.2 s wall]
--- warm restart: stopped, data and images kept

$ npx eachform dev down --local
stopped the local stack eachform-local-ad92d99a1159 (data kept)
[exit 0]

$ npx eachform dev --local
ok  exported the contract (sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179) from src/eachform/server.ts
ok  kit matches the pins in eachform.json (kit 0.0.0 (e280e375d800, uncommitted changes), local stack sha256:23c79ead1116…) (220 ms)
ok  local stack images already in Docker (465 ms)
ok  control plane healthy: Postgres (TLS 1.3), object store, management web, queue, scheduler (http://127.0.0.1:8790) (12282 ms)
ok  seeded: shop/development, tenant acme (Studio on), credentials in .eachform/stack/ (289 ms)
ok  build worker and runtime up (runtime on 127.0.0.1:7392, managed mode) (3689 ms)
logged in to http://127.0.0.1:8790 as owner@acme.test in acme (owner)
  token saved to …/outside-e7c/config/eachform/config.json (mode 0600)
ok  contract sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179 and catalog sha256:1dbc504b94985c60118b3ce78966fd25cefa724d6bc474da557e0bf87ec2019c active in shop/development (362 ms)
ok  runtime synced the signed snapshot (state active) (3 ms)
host settings written to .eachform/dev.env (runtime, Studio broker; mode 0600)

Console:  http://127.0.0.1:8790  (owner@acme.test, password "password": a public dev password, local stack only)
App:      http://localhost:3927  (start it with the settings: node --env-file=.eachform/dev.env <your server>)
Studio:   http://localhost:3927/studio  (as a user your resolveUser returns with role admin, tenant acme)
CLI:      logged in to http://127.0.0.1:8790
Stop:     eachform dev down --local   (--purge also deletes the data and .eachform/stack)
Then:     eachform doctor
[exit 0, 17.9 s wall]
```

| Start                                                        | Wall time  | Where it goes                                                                                        |
| ------------------------------------------------------------ | ---------- | ---------------------------------------------------------------------------------------------------- |
| cold: load 3 images, new keys, new volumes, migrations, seed | **32.1 s** | load 4.2 s, keys 3.3 s, control plane 13.5 s, seed 2.2 s, worker+runtime 4.3 s, first snapshot 3.3 s |
| warm restart (`dev down --local`, data and images kept)      | **17.9 s** | control plane 12.3 s (Postgres and SeaweedFS start, migrate)                                         |
| warm, stack running (re-run)                                 | **8.2 s**  | one-shot TLS and migrate re-run 3.6 s, runtime up 2.9 s                                              |

Earlier runs of the same flow: cold 32.7 s and 31.7 s, warm restart 21.5 s, warm running 10.4 s.

### The app, `doctor` and Studio

```text
--- the app with .eachform/dev.env

$ npx eachform doctor --url http://localhost:3927 --header cookie: session=alice-token
eachform doctor: …/outside-e7c/shop (level 1)
  ok    project            eachform.json is valid (shop/development)
  ok    packages           @eachform/server 0.0.0, @eachform/react 0.0.0
  ok    server module      src/eachform/server.ts imports server-only
  ok    client bundles     no client component imports the server module or @eachform/server
  ok    server module      exports eachform (shop/development)
  ok    resolveUser        a request without credentials gets no user
  ok    resolveUser        the signed-in request is tenant acme, user alice (admin)
  ok    route              src/app/api/eachform/[...eachform]/route.ts serves /api/eachform
  ok    origin             allowed: http://localhost:3927
  ok    contract           eachform/contract.json matches the server (sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179)
  ok    catalog            eachform/catalog.json matches the server (sha256:1dbc504b94985c60118b3ce78966fd25cefa724d6bc474da557e0bf87ec2019c)
  ok    components         0 host component(s); 17 built in
  ok    schemas            no schema conversion warnings
  ok    runtime            state active, generation 1, mode managed
  --    installation index not configured (optional)
  ok    studio             Studio relay configured
  ok    route reachable    http://localhost:3927/api/eachform/slots answers (405 to GET, as expected)
  ok    studio endpoint    /api/eachform/studio/capabilities answers (403: sign in as an admin to use it)
  ok    credentials        logged in to http://127.0.0.1:8790 as owner@acme.test in acme (owner)
  ok    linked             shop/development exists
  --    dev tenant         cannot be checked yet (no tenant mapping API): see the Console, Tenants
21 ok, 0 warning(s), 0 failed
[exit 0]

--- Studio through the app, as the browser asks (tenant admin alice of tenant acme)
$ curl -s -H "cookie: session=alice-token" -H "x-eachform-request: 1" -H "origin: http://localhost:3927" http://localhost:3927/api/eachform/studio/capabilities
{"appId":"shop","environmentId":"01a2472e-b334-7463-a00d-b5bb624959fd","tenantId":"acme","actorId":"alice","contractDigest":"sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179","instance":"upfZKmaXKt3CVoiOc0jd7tdZFrLrVPjJWkc4T9Hy53U","canPublish":true,"authoring":null}
HTTP 200
$ curl -s -H "x-eachform-request: 1" http://localhost:3927/api/eachform/studio/capabilities   # signed out
{"code":"studio_author_required"}
HTTP 403
```

`doctor`'s own Studio probe sends no `x-eachform-request` header, so it gets the CSRF refusal and
reports the endpoint as answering; the request a browser page makes returns the session for the
tenant admin.

```text
--- containers
SERVICE                STATUS                            PORTS
build-worker           Up 2 seconds
management             Up 11 seconds (healthy)           127.0.0.1:8790->8000/tcp
management-queue       Up 12 seconds                     8000/tcp
management-scheduler   Up 12 seconds                     8000/tcp
objectstore            Up 16 seconds (healthy)           7333/tcp, 8080/tcp, 8333/tcp, 8888/tcp, 9333/tcp, 18080/tcp, 18888/tcp, 19333/tcp
postgres               Up 15 seconds (healthy)           5432/tcp
runtime                Up 2 seconds (health: starting)   127.0.0.1:7392->7171/tcp
eachform-local-ad92d99a1159-runtime-1 21.96MiB / 1GiB
eachform-local-ad92d99a1159-build-worker-1 3.207MiB / 31.35GiB
eachform-local-ad92d99a1159-management-1 35.62MiB / 31.35GiB
eachform-local-ad92d99a1159-management-queue-1 24.93MiB / 31.35GiB
eachform-local-ad92d99a1159-management-scheduler-1 35.27MiB / 31.35GiB
eachform-local-ad92d99a1159-postgres-1 34.51MiB / 31.35GiB
eachform-local-ad92d99a1159-objectstore-1 154.2MiB / 31.35GiB
```

`.eachform/dev.env` and `.eachform/` after the run (secrets elided):

```text
--- .eachform/dev.env (secrets elided)
# Written by `eachform dev --local` for this checkout: local development settings and credentials.
# Do not commit or share. Start the host with: node --env-file=.eachform/dev.env <server>
APP_ORIGIN=http://localhost:3927
EACHFORM_RUNTIME_URL=http://127.0.0.1:7392
EACHFORM_RUNTIME_KEY_ID=dev
EACHFORM_RUNTIME_SECRET=<elided>
EACHFORM_STUDIO_URL=http://127.0.0.1:8790
EACHFORM_STUDIO_BROKER_TOKEN=<elided>
.eachform:
total 24
drwx------ 3 elijah elijah .
drwxr-xr-x 8 elijah elijah ..
-rw------- 1 elijah elijah dev.env
-rw-r--r-- 1 elijah elijah next.log
-rw------- 1 elijah elijah runtime-key
drwx------ 5 elijah elijah stack

.eachform/stack:
total 48
drwx------ 5 elijah elijah .
drwx------ 3 elijah elijah ..
-rw------- 1 elijah elijah build-worker-token
drwx------ 2 elijah elijah builds
-rw------- 1 elijah elijah cli-token
-rw------- 1 elijah elijah compose.env
-rw------- 1 elijah elijah environment-id
drwx------ 2 elijah elijah keys
drwx------ 6 elijah elijah runtime-cache
-rw------- 1 elijah elijah runtime-token
-rw------- 1 elijah elijah secrets.json
-rw------- 1 elijah elijah studio-broker-token
```

### Teardown

```text
$ npx eachform dev down --local --purge
stopped the local stack eachform-local-ad92d99a1159 and deleted its volumes
deleted .eachform/stack (keys, tokens, secrets, runtime cache)
exit 0
$ docker ps -a | grep eachform-local; docker volume ls | grep eachform-local; docker network ls | grep eachform-local
(nothing)
```

## Known gaps

- **A build through the local worker was only validated, not compiled.** `feature push` +
  `build start --wait` of `examples/features/installation-compliance` for app `shop` leased and
  failed at `validate` (19 ms; its slots are not in `shop`'s contract), so the compile step in a
  Docker container started through the mounted socket was not exercised in this run.
- **One warm re-run failed once** (of six on a running stack): `up --wait` of the control plane
  returned an error after 3 s; the compose error line was cut off by the log tail. Not reproduced
  in the next five. The failure output now ends with compose's own last lines and names the
  cause in the message.
- **Process environment wins over `.eachform/dev.env`** (`node --env-file` and the CLI's probe do
  not override variables that are already set). A shell that exports another `APP_ORIGIN`,
  `EACHFORM_API_URL` or `EACHFORM_STUDIO_*` (this one did, from the repository's `.env`) points
  the app and `doctor` elsewhere; `doctor` showed it as an origin warning and a 401.
- The `dev tenant` doctor check stays skipped (no tenant-mapping API); `dev --local` maps the
  tenant through the Console.
- Docker Desktop (macOS, Windows) untested; tested on WSL2 Docker Engine only.
- Seeding depends on Console routes and Inertia props (ADR-0034, tentative).
