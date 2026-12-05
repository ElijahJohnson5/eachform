# E7-b evidence: `init --apply` and `doctor` outside the repository

Date: 2026-12-05. Branch `wp/e7-cli` at `6c56f46` (the packages were packed from it). ADR-0032.

**Result.** In a fresh `create-next-app` outside the repository, with the packed SDK and CLI:
`eachform init --apply` wrote the project file, the server module and the one route; after filling
in `resolveUser` (the one function) and exporting the contract (`eachform check --write`),
`eachform doctor` passed every check except the ones that need the control plane:

| Failing check     | Code   | Why it needs the control plane                                                         |
| ----------------- | ------ | -------------------------------------------------------------------------------------- |
| `studio`          | EF0180 | `EACHFORM_STUDIO_URL` and `EACHFORM_STUDIO_BROKER_TOKEN` come from a Console broker    |
| `studio endpoint` | EF0180 | the relay answers `503 studio_not_configured` without that broker                      |
| `credentials`     | EF0160 | no CLI login (`eachform login`); with `--offline` this and the link checks are skipped |

The runtime check passed against a runtime sidecar started by hand (see "The runtime" below):
`eachform dev` could not provide it here, because the only dev kit on this machine pins an older
SDK and building a new kit compiles the runtime in Docker, which was not run on this shared
machine.

## Environment

| What              | Version                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------- |
| Node              | 26.14.0                                                                                     |
| npm               | 11.21.3                                                                                     |
| create-next-app   | 16.4.6 (pinned; Next.js 16.4.6, React 19.3.0, Turbopack, cacheComponents)                   |
| Working directory | `/tmp/claude-1000/s/014283512035/scratchpad/outside-e7b/run2/shop` (outside the repository) |
| Environment       | `env -i HOME=… PATH=… NEXT_TELEMETRY_DISABLED=1`: no `EACHFORM_*` variables                 |

Tarballs (`pnpm -C packages/<dir> pack` after `pnpm exec tsc -b`):

```text
ae03ecc870d5524ed7c235dc088cf3fc22e40c5d9b435ba92bd9616cf9725380  eachform-authoring-0.0.0.tgz
c3f8a529f0a937aba40e4e23db98e8b4c34d25a14aecc9758d71510e56b10c23  eachform-cli-0.0.0.tgz
091b33b7d88f7b6be5eb0715f24ebdf62a92423b0f9925e53fb48fdb128a05dd  eachform-protocol-0.0.0.tgz
0449a4f8063b2eff868e5ab9b1d571888ad90d44de0870f82752e6c6b405d674  eachform-react-0.0.0.tgz
085425a3b2014003de18649cb48988e695fb3e57bab0cf0f2e7d270e235e5df2  eachform-server-0.0.0.tgz
```

## Commands and output

npm's progress and warnings are left out; everything else is verbatim.

```text
$ npx --yes create-next-app@16.4.6 shop --ts --app --src-dir --no-tailwind --no-eslint \
    --no-react-compiler --import-alias '@/*' --use-npm --disable-git --no-agent-feedback --yes
Success! Created shop at …/outside-e7b/run2/shop
[exit 0]

$ npm pkg set overrides.@eachform/protocol=file:../../tarballs/eachform-protocol-0.0.0.tgz \
    overrides.@eachform/server=file:../../tarballs/eachform-server-0.0.0.tgz \
    overrides.@eachform/authoring=file:../../tarballs/eachform-authoring-0.0.0.tgz
$ npm install ../../tarballs/eachform-server-0.0.0.tgz ../../tarballs/eachform-react-0.0.0.tgz \
    ../../tarballs/eachform-protocol-0.0.0.tgz
added 9 packages in 1s
$ npm install --save-dev ../../tarballs/eachform-cli-0.0.0.tgz ../../tarballs/eachform-authoring-0.0.0.tgz
added 9 packages in 5s

$ npx eachform --version
eachform 0.0.0 (protocol 1)

$ npx eachform init
eachform init: Next.js App Router app (npm, routes in src/app/) in …/outside-e7b/run2/shop

Files it would write:
  + eachform.json                                project file: app, environment, server module, exports
  + src/eachform/server.ts                       your server module: fill in resolveUser
  + src/app/api/eachform/[...eachform]/route.ts  one route for slots, pages, forms and Studio
  ~ .gitignore                                   add .eachform/ (the local runtime key and settings)
Dependencies:
  npm install server-only

Nothing was written. Run `npx eachform init --apply` to write these files.
[exit 0]

$ npx eachform init --apply --app shop --env development
… (the same list, then)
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

$ npm install server-only@0.0.1
added 1 package in 261ms
```

`doctor` right after `init`, before anything was filled in:

```text
$ npx eachform doctor --offline
eachform doctor: …/outside-e7b/run2/shop (level 1)
  ok    project            eachform.json is valid (shop/development)
  ok    packages           @eachform/server 0.0.0, @eachform/react 0.0.0
  ok    server module      src/eachform/server.ts imports server-only
  ok    client bundles     no client component imports the server module or @eachform/server
  FAIL  resolveUser        src/eachform/server.ts still has the TODO in resolveUser
        EF0101: Fill in resolveUser in your server module (return the signed-in user’s tenantId, id and role, or null) and delete its TODO(eachform) line.
  ok    server module      exports eachform (shop/development)
  ok    resolveUser        a request without credentials gets no user
  --    resolveUser        not tried with a signed-in request: pass --header "cookie: <your session cookie>"
  ok    route              src/app/api/eachform/[...eachform]/route.ts serves /api/eachform
  ok    origin             allowed: http://localhost:3000
  FAIL  contract           eachform/contract.json is missing
        EF0150: Run `eachform check --write` (local) or `eachform contracts sync` (also registers it), then commit the exported files.
  FAIL  catalog            eachform/catalog.json is missing
        EF0151: Run `eachform check --write` (local) or `eachform contracts sync`, then commit the exported catalog.
  ok    components         0 host component(s); 17 built in
  ok    schemas            no schema conversion warnings
  FAIL  runtime            no runtime connection (EACHFORM_RUNTIME_URL, _KEY_ID, _SECRET)
        EF0170: Run `eachform dev` (it starts a local runtime and writes .eachform/dev.env), or set EACHFORM_RUNTIME_URL, _KEY_ID and _SECRET.
  --    installation index not configured (optional)
  FAIL  studio             EACHFORM_STUDIO_URL and EACHFORM_STUDIO_BROKER_TOKEN are not set
        EF0180: Issue a Studio broker in the Console and set EACHFORM_STUDIO_URL and EACHFORM_STUDIO_BROKER_TOKEN on the server.
  ok    route reachable    http://localhost:3000/api/eachform/slots answers (405 to GET, as expected)
  ok    studio endpoint    /api/eachform/studio/capabilities answers (403: sign in as an admin to use it)
  --    control plane      skipped (--offline): credentials, link, app/environment, dev tenant
15 ok, 0 warning(s), 5 failed
error[EF0101]: 5 check(s) failed
  fix: Fix the checks marked FAIL above (each says how), then run eachform doctor again.
[exit 1]
```

The two `route reachable` and `studio endpoint` lines above answered from **another app** on
`localhost:3000` (another session's reference app on this machine): `doctor` cannot tell two
Eachform apps on the same origin apart. The rest of the run uses port 3917 and `--url`.

### The one function

`resolveUser` filled in against a stand-in session store (`src/lib-session.ts`, a map from a
`session` cookie to `{ orgId, userId, role }`), and the TODO line removed:

```ts
resolveUser: async (request) => {
  const session = await getSession(request.headers.get('cookie'));
  return session ? { tenantId: session.orgId, id: session.userId, role: session.role } : null;
},
```

`eachform.json`'s `origin` was set to `http://localhost:3917`, the port this run uses.

```text
$ npx eachform check
eachform check: src/eachform/server.ts against the committed exports
  MISSING  contract  eachform/contract.json  sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179
  MISSING  catalog   eachform/catalog.json  sha256:1dbc504b94985c60118b3ce78966fd25cefa724d6bc474da557e0bf87ec2019c
error[EF0501]: the committed exports do not match the server module
  fix: Run `eachform check --write` (or `eachform contracts sync`) and commit the exported files.
[exit 1]

$ npx eachform check --write
wrote eachform/contract.json
wrote eachform/catalog.json
eachform check: src/eachform/server.ts against the committed exports
  ok     contract  eachform/contract.json  sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179
  ok     catalog   eachform/catalog.json  sha256:1dbc504b94985c60118b3ce78966fd25cefa724d6bc474da557e0bf87ec2019c
[exit 0]
```

### The runtime

A runtime sidecar for app `shop` from the main checkout's debug build
(`target/debug/eachform-runtime`, built from `main` the same day), in local mode with the exported
contract and no features, on `127.0.0.1:7391` with a random key; the app got
`EACHFORM_RUNTIME_URL`, `_KEY_ID` and `_SECRET` in `.env.local`:

```sh
EACHFORM_RUNTIME_KEYS="dev-1:$SECRET" eachform-runtime serve \
  --config .eachform/runtime/eachform.local.json --listen 127.0.0.1:7391
# .eachform/runtime/eachform.local.json:
# { "protocol": 1, "appId": "shop", "environment": "development", "generation": 1,
#   "contract": "contract.json", "features": {}, "installations": [] }
```

### The app and `doctor`

```text
$ npm run build
▲ Next.js 16.4.6 (Turbopack)
- Environments: .env.local
- Cache Components enabled
✓ Compiled successfully in 6.2s
Route (app)
┌ ○ /
├ ○ /_not-found
└ ƒ /api/eachform/[...eachform]
[exit 0]

$ npx next start -p 3917 &

$ npx eachform doctor --offline --url http://localhost:3917 --header 'cookie: session=alice-token'
eachform doctor: …/outside-e7b/run2/shop (level 1)
  ok    project            eachform.json is valid (shop/development)
  ok    packages           @eachform/server 0.0.0, @eachform/react 0.0.0
  ok    server module      src/eachform/server.ts imports server-only
  ok    client bundles     no client component imports the server module or @eachform/server
  ok    server module      exports eachform (shop/development)
  ok    resolveUser        a request without credentials gets no user
  ok    resolveUser        the signed-in request is tenant acme, user alice (admin)
  ok    route              src/app/api/eachform/[...eachform]/route.ts serves /api/eachform
  ok    origin             allowed: http://localhost:3917
  ok    contract           eachform/contract.json matches the server (sha256:492f04648dae59b79b173ce0c7be283a4dc3a459022c91aa1f27f2ce352af179)
  ok    catalog            eachform/catalog.json matches the server (sha256:1dbc504b94985c60118b3ce78966fd25cefa724d6bc474da557e0bf87ec2019c)
  ok    components         0 host component(s); 17 built in
  ok    schemas            no schema conversion warnings
  ok    runtime            state active, generation 1, mode local
  --    installation index not configured (optional)
  FAIL  studio             EACHFORM_STUDIO_URL and EACHFORM_STUDIO_BROKER_TOKEN are not set
        EF0180: Issue a Studio broker in the Console and set EACHFORM_STUDIO_URL and EACHFORM_STUDIO_BROKER_TOKEN on the server.
  ok    route reachable    http://localhost:3917/api/eachform/slots answers (405 to GET, as expected)
  FAIL  studio endpoint    the Studio relay answers 503 studio_not_configured
        EF0180: Issue a Studio broker in the Console and set EACHFORM_STUDIO_URL and EACHFORM_STUDIO_BROKER_TOKEN on the server.
  --    control plane      skipped (--offline): credentials, link, app/environment, dev tenant
17 ok, 0 warning(s), 2 failed
error[EF0180]: 2 check(s) failed
  fix: Fix the checks marked FAIL above (each says how), then run eachform doctor again.
[exit 1]

$ npx eachform doctor --url http://localhost:3917 --header 'cookie: session=alice-token'
… (the same 17 lines, then)
  FAIL  credentials        not logged in: no management URL
        EF0160: Run `eachform login --api-url <url> --token-stdin`, or set EACHFORM_API_URL and EACHFORM_TOKEN.
16 ok, 0 warning(s), 3 failed
error[EF0180]: 3 check(s) failed
[exit 1]
```

`doctor --json` printed the same checks as one JSON document (`{ root, levels, ok, checks }`).

### `eachform dev`

```text
$ npx eachform dev
ok  exported the contract (sha256:492f0464…) from src/eachform/server.ts
--  not syncing the contract to shop/development: not logged in (eachform login)
error[EF0401]: no dev kit found (looked for eachform-devkit, ../eachform-devkit)
  fix: Put the dev kit from your Eachform provider in ./eachform-devkit (or set "dev.kit" in eachform.json, or EACHFORM_DEVKIT).
[exit 1]

$ npx eachform dev --yes --kit /home/elijah/dev/adaptive/target/eachform-devkit
ok  exported the contract (sha256:492f0464…) from src/eachform/server.ts
--  not syncing the contract to shop/development: not logged in (eachform login)
kit /home/elijah/dev/adaptive/target/eachform-devkit
  version 0.0.0, source beae843071f2e92c3a3f242d5d9441fbdff48bf4
  …
pinned this kit in …/shop/eachform.json. Review the change and commit it.
ok  Node 26.14.0, Docker daemon linux/amd64 (38 ms)
error[EF0001]: node_modules/@eachform/protocol is not the pinned kit tarball (dist/semantic-change-facts.d.ts, dist/semantic-change-facts.d.ts.map, dist/semantic-change-facts.js differ). Reinstall the SDK from the pinned kit: npm ci (or delete node_modules and run npm install).
[exit 1]
```

`dev` exported, skipped the sync honestly, found and trusted the kit (`--yes`, pins written into
`eachform.json`), then refused to start because the kit (built from `beae843`) pins an SDK older
than the one installed. A kit for this branch needs `mise run devkit:pack` (Rust compiled inside
Docker); it was not built here because another work package was compiling Rust on the same
machine. The onboarding smoke (`mise run onboarding:smoke`) covers `dev` with a matching kit.

## Found and fixed during this run

- Next.js 16.4's `create-next-app` enables `cacheComponents`, which refuses
  `export const runtime = 'nodejs'` in a route. The generated route (and the reference app's)
  no longer sets it; route handlers run on Node.js by default.
- Nothing could write the committed exports without a control plane or a dev kit:
  `eachform check --write` does, and `EF0150`/`EF0151`/`EF0501` say so.
- `eachform dev --kit` was ignored when no kit was found by the search; the flag now wins.
- `projectConfig()` made Turbopack trace the whole app (dynamic `join(cwd, …)`); fixed with
  `turbopackIgnore` comments (seen in the reference app's build).

## Reproduce

The two scripts used (clean environment, `env -i HOME="$HOME" PATH="$PATH"
NEXT_TELEMETRY_DISABLED=1 bash <script>`) did exactly the steps above; the second also started
and stopped the runtime and `next start`, and ran `doctor --json`.
