# E7-d evidence: the control-plane APIs the CLI needed

**Date:** 2026-12-05 · **Branch:** `wp/e7-cli-apis` · **ADRs:** [0032](../adr/0032-cli-project-file-and-command-model.md)
(amendment), [0021](../adr/0021-coordinated-guard-activation.md) (amendment),
[0034](../adr/0034-local-stack-images.md) · **Machine:** WSL2 (Linux 6.18), Docker 29.8.0, Compose
5.5.1, Node 26.14.0.

What changed for a provider engineer: `eachform link` lists the apps and environments of the
control plane (and creates them for owners), `eachform dev --local` provisions the local control
plane with one console command (`eachform:seed-dev --app …`) instead of signing in to the Console,
`eachform doctor` checks the dev tenant for real, and the host's Studio broker reports guard
rollouts itself.

## Setup

The kit was built from this branch (`CARGO_BUILD_JOBS=4 mise run devkit:pack`, 184 s with the
management image rebuilt, 16 s after a CLI-only change) and copied to `…/outside-e7d`
(`/tmp/claude-1000/s/014283512035/scratchpad/outside-e7d`). The app is the E7-c one
(`create-next-app` 16.4.6, `eachform init --apply`, `resolveUser` against a stand-in session store:
cookie `session=alice-token` is user `alice`, role `admin`, tenant `acme`), copied without its
installs, state, pins and `apiUrl`; the SDK and CLI installed from the new kit's tarballs and
`eachform dev trust` run. The CLI's login went to `$XDG_CONFIG_HOME=…/outside-e7d/config`. Every
command ran with `env -i HOME PATH TERM XDG_CONFIG_HOME` (no repository `.env`). The terminal for
`link` was a pseudo-terminal driven by a small script that answered the prompts (Enter, `2`,
`preview`); the typed answers show after each prompt.

## `dev --local` (cold), `link` (picker), `dev --local` for the new environment, warm re-run

The cold run provisions `shop/development` with `seed-dev --app shop --environment development
--tenant acme --runtime-credential --studio-broker --cli-token --build-worker --json` (all four
tokens; a new stack). `link` then shows the token's apps and environments and, for the owner,
creates the test environment `preview`. The next `dev --local` sees a live CLI token and another
environment, so it asks `seed-dev` only for a runtime credential and a Studio broker, and empties
the runtime's cache (the old environment's snapshot). The warm re-run seeds nothing.

```text

$ npx eachform dev --local --yes
ok  exported the contract (sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179) from src/eachform/server.ts
ok  kit matches the pins in eachform.json (kit 0.0.0 (f9550cabddc8, uncommitted changes), local stack sha256:91ae8b5f29c0…) (208 ms)
ok  local stack images already in Docker (451 ms)
ok  generated the stack's SLH-DSA dev signing keys (3192 ms)
ok  control plane healthy: Postgres (TLS 1.3), object store, management web, queue, scheduler (http://127.0.0.1:8790) (12969 ms)
ok  provisioned with eachform:seed-dev: shop/development, tenant acme (Studio on); new runtime, studioBroker, cli, buildWorker token(s) in .eachform/stack/ (1965 ms)
ok  build worker and runtime up (runtime on 127.0.0.1:7392, managed mode) (3918 ms)
linked eachform.json to shop/development on http://127.0.0.1:8790
logged in to http://127.0.0.1:8790 as owner@acme.test in acme (owner)
  token saved to …/outside-e7d/config/eachform/config.json (mode 0600)
ok  contract sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179 and catalog sha256:1dbc504b94985c60118b3ce78966fd25cefa724d6bc474da557e0bf87ec2019c active in shop/development (638 ms)
ok  runtime synced the signed snapshot (state active) (1267 ms)
host settings written to .eachform/dev.env (runtime, Studio broker; mode 0600)

Console:  http://127.0.0.1:8790  (owner@acme.test, password "password": a public dev password, local stack only)
App:      http://localhost:3927  (start it with the settings: node --env-file=.eachform/dev.env <your server>)
Studio:   http://localhost:3927/studio  (as a user your resolveUser returns with role admin, tenant acme)
CLI:      logged in to http://127.0.0.1:8790
Stop:     eachform dev down --local   (--purge also deletes the data and .eachform/stack)
Then:     eachform doctor
[exit 0, 25.0 s]
--- .eachform/stack (tokens elided)
  build-worker-token
  builds
  cli-token
  compose.env
  environment-id
  keys
  runtime-cache
  runtime-token
  secrets.json
  studio-broker-token

$ npx eachform link        # on a terminal: Enter (keep shop), 2 (create), preview
Apps in acme on http://127.0.0.1:8790 (you are owner):
  1) shop                     development
  2) create a new app
Choose 1-2 [1]:
Environments of shop:
  1) development  (test)
  2) create a new test environment
Choose 1-2 [1]: 2
Name of the new environment: preview
linked …/outside-e7d/shop/eachform.json to shop/preview on http://127.0.0.1:8790
next: eachform dev, then eachform doctor
[exit 0]
--- eachform.json after link
{
  "$schema": "./node_modules/@eachform/cli/eachform.schema.json",
  "app": "shop",
  "environment": "preview",
  "apiUrl": "http://127.0.0.1:8790",
  "origin": "http://localhost:3927",
  "server": "src/eachform/server.ts",
  …(dev: runtimePort, tenant "acme", the kit pins)
}

$ npx eachform dev --local --yes
ok  exported the contract (sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179) from src/eachform/server.ts
ok  kit matches the pins in eachform.json (kit 0.0.0 (f9550cabddc8, uncommitted changes), local stack sha256:91ae8b5f29c0…) (219 ms)
ok  local stack images already in Docker (486 ms)
ok  control plane healthy: Postgres (TLS 1.3), object store, management web, queue, scheduler (http://127.0.0.1:8790) (3590 ms)
ok  provisioned with eachform:seed-dev: shop/preview, tenant acme (Studio on); new runtime, studioBroker token(s) in .eachform/stack/ (1167 ms)
ok  environment changed: cleared the runtime cache of 01a2475d… (723 ms)
ok  build worker and runtime up (runtime on 127.0.0.1:7392, managed mode) (4376 ms)
logged in to http://127.0.0.1:8790 as owner@acme.test in acme (owner)
  token saved to …/outside-e7d/config/eachform/config.json (mode 0600)
ok  contract sha256:831a9d5e236045087f208dcde223f70eef24efdf6d27edf1080e90277a0352b1 and catalog sha256:4ee525a9c0e86b3a06d9b3cfe49131edb7adf4cb375366ec72d15265e62ec3d0 active in shop/preview (424 ms)
ok  runtime synced the signed snapshot (state active) (3283 ms)
host settings written to .eachform/dev.env (runtime, Studio broker; mode 0600)

Console:  http://127.0.0.1:8790  (owner@acme.test, password "password": a public dev password, local stack only)
App:      http://localhost:3927  (start it with the settings: node --env-file=.eachform/dev.env <your server>)
Studio:   http://localhost:3927/studio  (as a user your resolveUser returns with role admin, tenant acme)
CLI:      logged in to http://127.0.0.1:8790
Stop:     eachform dev down --local   (--purge also deletes the data and .eachform/stack)
Then:     eachform doctor
[exit 0, 14.7 s]

$ npx eachform dev --local --yes
ok  exported the contract (sha256:831a9d5e236045087f208dcde223f70eef24efdf6d27edf1080e90277a0352b1) from src/eachform/server.ts
ok  kit matches the pins in eachform.json (kit 0.0.0 (f9550cabddc8, uncommitted changes), local stack sha256:91ae8b5f29c0…) (231 ms)
ok  local stack images already in Docker (473 ms)
ok  control plane healthy: Postgres (TLS 1.3), object store, management web, queue, scheduler (http://127.0.0.1:8790) (3562 ms)
ok  already provisioned: shop/preview, tenant acme (Studio on); credentials in .eachform/stack/ still valid (20 ms)
ok  build worker and runtime up (runtime on 127.0.0.1:7392, managed mode) (2875 ms)
logged in to http://127.0.0.1:8790 as owner@acme.test in acme (owner)
  token saved to …/outside-e7d/config/eachform/config.json (mode 0600)
ok  contract sha256:831a9d5e236045087f208dcde223f70eef24efdf6d27edf1080e90277a0352b1 and catalog sha256:4ee525a9c0e86b3a06d9b3cfe49131edb7adf4cb375366ec72d15265e62ec3d0 active in shop/preview (287 ms)
ok  runtime synced the signed snapshot (state active) (2 ms)
host settings written to .eachform/dev.env (runtime, Studio broker; mode 0600)

Console:  http://127.0.0.1:8790  (owner@acme.test, password "password": a public dev password, local stack only)
App:      http://localhost:3927  (start it with the settings: node --env-file=.eachform/dev.env <your server>)
Studio:   http://localhost:3927/studio  (as a user your resolveUser returns with role admin, tenant acme)
CLI:      logged in to http://127.0.0.1:8790
Stop:     eachform dev down --local   (--purge also deletes the data and .eachform/stack)
Then:     eachform doctor
[exit 0, 7.9 s]
```

## The app, `doctor`, and the host reporting a guard rollout

`next build` and `next start -p 3927` with `.eachform/dev.env`, then `doctor` (control plane
included, dev tenant checked through `GET …/tenants`), then a three-line module in the app calling
`guardRolloutReporterFromEnv()` from `@eachform/server` with the settings `dev --local` wrote
(broker token, app, environment): a report, the same report again, and the same `reportId` for
another body. The row it left in the stack's control database names no user but the broker
credential, whose scopes include `guard-rollouts:report`.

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
# The broker may also report guard rollouts (guardRolloutReporterFromEnv).
EACHFORM_APP=shop
EACHFORM_ENVIRONMENT=preview

$ npx eachform doctor --url http://localhost:3927 --header cookie: session=alice-token
eachform doctor: …/outside-e7d/shop (level 1)
  ok    project            eachform.json is valid (shop/preview)
  ok    packages           @eachform/server 0.0.0, @eachform/react 0.0.0
  ok    server module      src/eachform/server.ts imports server-only
  ok    client bundles     no client component imports the server module or @eachform/server
  ok    server module      exports eachform (shop/preview)
  ok    resolveUser        a request without credentials gets no user
  ok    resolveUser        the signed-in request is tenant acme, user alice (admin)
  ok    route              src/app/api/eachform/[...eachform]/route.ts serves /api/eachform
  ok    origin             allowed: http://localhost:3927
  ok    contract           eachform/contract.json matches the server (sha256:831a9d5e236045087f208dcde223f70eef24efdf6d27edf1080e90277a0352b1)
  ok    catalog            eachform/catalog.json matches the server (sha256:4ee525a9c0e86b3a06d9b3cfe49131edb7adf4cb375366ec72d15265e62ec3d0)
  ok    components         0 host component(s); 17 built in
  ok    schemas            no schema conversion warnings
  ok    runtime            state active, generation 1, mode managed
  --    installation index not configured (optional)
  ok    studio             Studio relay configured
  ok    route reachable    http://localhost:3927/api/eachform/slots answers (405 to GET, as expected)
  ok    studio endpoint    /api/eachform/studio/capabilities answers (403: sign in as an admin to use it)
  ok    credentials        logged in to http://127.0.0.1:8790 as owner@acme.test in acme (owner)
  ok    linked             shop/preview exists
  ok    dev tenant         acme is mapped in shop/preview (Studio on)
21 ok, 0 warning(s), 0 failed
[exit 0]

--- the host reports a guard rollout step with its broker (guardRolloutReporterFromEnv)
$ node --env-file=.eachform/dev.env .eachform/report.mjs
first:  {"ok":true,"recorded":true,"reportId":"e7d-proof-rollout-1:v1"}
replay: {"ok":true,"recorded":false,"reportId":"e7d-proof-rollout-1:v1"}
reused: {"ok":false,"detail":"HTTP 409","reportId":"e7d-proof-rollout-1:v1"}
[exit 0]
--- the row in the stack database
job.complete.before|suspended|1|e7d-proof-rollout-1:v1|t|dev-seed shop/preview studio broker|["guard-rollouts:report", "studio:exchange"]
```

(`--  installation index not configured (optional)` is a skipped optional check, as in E7-c.)

The stack was then stopped with `eachform dev down --local --purge`; the shared `infra/compose.yml`
stack (`:54320`, `:8333`) was untouched.

## Tests

- Management (`cargo nextest`, own database `eachform_control_e7dt`): 215 tests, 215 passed,
  including `cli_apis` (apps, environments, builds, tenants; organization isolation, scopes,
  roles, cursor, 404/409/422), `guard_rollout_hosts` (host reports: scope, own environment only,
  replay 200, reused id 409, revoked broker 401, runtime/build-worker 403),
  `installation_binding` (If-Match 412/422/`*`) and `seed_dev` (`--app` JSON, only the tokens
  asked for, production refusal).
- CLI: `packages/cli/src/control-plane.test.ts` (link picker, flags, `--create`, EF0161/EF0163;
  status and templates offer from the build list; If-Match and EF0606; dev tenant mapping and
  doctor's finding), `dev-local-seed.test.ts` (arguments, result line, warm-run plan).
- SDK: `packages/server-sdk/src/guard-fleet-report.test.ts` (report, replay recorded once, retry
  with the same id, refusal not retried, never throws, loopback-only http, env settings).
