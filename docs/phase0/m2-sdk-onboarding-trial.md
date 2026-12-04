# M2 SDK onboarding trial: Level 1 on an independent host

First M2 slice (`docs/eachform-self-service-implementation-plan.md` section 5.2, "SDK integration
audit and simplification" and "Deployment requirements by level"; section 7, M2 row; section 10).
Question: can an app outside the monorepo install the SDKs as packages and render one authorized
read-only extension (Level 1: a slot and a read resource, no storage, actions, guards or hooks)
through public entry points? Can the server SDK resolve the same verified fixture without the
sidecar?

Answer: yes through the supported sidecar path, after four packaging fixes. SDK-local resolution
also works as a throwaway prototype, but it re-implements the runtime's loader policy in a second
language. It stays out of the SDK. The details are in
[SDK-local resolution experiment](#sdk-local-resolution-experiment).

Base commit `a6ab3565941dd032503df45744750729af4c130b` on `wp/m2-sdk-onboarding`, plus the
working-tree changes listed in [Files](#files).

## What was built

| Piece                                             | Path                                        |
| ------------------------------------------------- | ------------------------------------------- |
| Independent host template (`acme-jobs`)           | `examples/independent-host/`                |
| Orchestrator (pack, verify, install, run, assert) | `scripts/onboarding-smoke.ts`               |
| Task                                              | `mise run onboarding:smoke` (`mise.toml`)   |
| Manifest test for the packed exports              | `packages/server-sdk/src/packaging.test.ts` |

`examples/independent-host` is not a pnpm workspace member. The workspace globs are `apps/*`,
`packages/*`, `examples/features/*`, `examples/features/*/hooks` and `tests/*`. The root
`tsconfig.json` does not reference the template either. It is a plain npm app with
`node:http` and a fake cookie session store. It has three users, `alice` (tenant-a,
dispatcher), `bob` (tenant-b, dispatcher) and `carol` (tenant-a, guest), and two jobs. The
host's own access rule `findJobForUser` lets a dispatcher read their own tenant's jobs. The
Eachform glue registers `jobs.get` with that rule as `authorize` and the slot
`job.details.sidebar`. The browser entry renders `<EachformSlot>` with the SDK's default
components. The installed fixture is the existing verified UI-only bundle
`infra/runtime/example/features/inspection-panel-demo` (a `jobs.get` read, a conditional alert
and a key/value row). It is installed for `tenant-a` only, with grant `jobs.read`.

`mise run onboarding:smoke` does the following:

1. Builds the runtime binary (`cargo build -p eachform-runtime --bin eachform-runtime --locked`,
   or `EACHFORM_RUNTIME_BIN`).
2. Builds the SDKs with `tsc -b` and deletes build outputs that have no source file. It then runs
   `pnpm -C packages/<dir> pack` for `protocol`, `server-sdk`, `react-sdk` and `cli`.
3. Checks each tarball the way a registry would serve it:
   - The manifest does not name `@eachform/source`.
   - No dependency field uses `workspace:`, `catalog:`, `link:` or `file:`.
   - Every `exports` and `bin` target is in the tarball.
   - There are no `*.test.*` or `.tsbuildinfo` files.
   - Every import in every shipped `.js`/`.d.ts` resolves. A relative import must resolve inside
     the tarball, and a bare import must be a Node builtin, the package itself or a declared
     dependency or peer.
4. Copies the template to `mktemp -d` (`/tmp/eachform-onboarding-*`) outside the repo and adds
   the fixture. It installs the tarballs with `npm install --ignore-scripts`. Every command in
   the outside app runs with a scrubbed environment (PATH, HOME, LANG, TMPDIR only). This matters
   because the repo's `.env`, loaded by mise, sets `APP_ORIGIN`, `EACHFORM_RUNTIME_KEYS` and
   `RUNTIME_PORT`.
5. In the app it runs:
   - `tsc` against the installed declarations with `skipLibCheck: false`. Server code and browser
     code use separate configs.
   - The esbuild client bundle.
   - `eachform --version` from the CLI tarball.
   - Contract export (`writeContract`) and digest pinning of `eachform.local.json`
     (`contractDigest` and `manifestDigest`).
6. Starts `eachform-runtime serve --config … --listen 127.0.0.1:7310` with a fresh 32-byte HMAC
   key. Then it starts the host on `127.0.0.1:3310`.
7. Runs `smoke/smoke.ts`, which drives Playwright Chromium against the host. It deletes the temp
   dir unless `ONBOARDING_KEEP=1` is set. `ONBOARDING_COLD=1` uses an empty npm cache. The
   default is `target/onboarding-smoke/npm-cache`.

Ports 3310 and 7310 can be overridden with `ONBOARDING_HOST_PORT` and `ONBOARDING_RUNTIME_PORT`.
They avoid 3000, 7171, 8000 and the e2e ports. No database is used.

### Smoke assertions (all pass)

| Check                                                                                                                                                    | Result                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `alice` (granted tenant, dispatcher) on `job-1`: slot route 200, 1 panel. "Installation compliance", the over-$5,000 alert and status `scheduled` render | pass                            |
| `bob` (tenant-b, no installation) on `job-2`: 200, 0 panels, no panel text                                                                               | pass                            |
| `carol` (tenant-a, no `jobs.read`) on `job-1`: 200, 0 panels. The host `authorize` refused and the SDK dropped the panel                                 | pass                            |
| `alice` on `job-2` (another tenant's job): 200, 0 panels                                                                                                 | pass                            |
| Anonymous slot POST: 401. Cross-origin POST (`Origin: http://evil.test`): 403                                                                            | pass                            |
| The browser never requests the runtime origin                                                                                                            | pass (checked on every request) |
| The client bundle has no `EACHFORM_RUNTIME`, no runtime origin, no Ajv and no `node:` imports                                                            | pass                            |

The client bundle is 270 KB minified. `react-dom` is 209 KB of it and `@eachform/react` 47 KB.
`@eachform/protocol` is imported type-only, so its validators stay out of the bundle.

## Environment and versions

Same machine and pins as `docs/phase0/m0-m1-implementation-report.md`: WSL2 Ubuntu, kernel
6.18.58.1, Node 26.14.0, pnpm 12.25.1, rustc 1.100.1. The outside app uses Node's bundled npm,
11.21.3. It pins TypeScript 7.0.2, esbuild 0.28.2, Playwright 1.65.1 (Chromium build already
downloaded by `mise run e2e:browsers`), React and react-dom 19.3.0, `@types/node` 26.6.11 and
`@types/react(-dom)` 19.3.0. These are the same exact versions as the workspace catalog. The SDK
packages are all `0.0.0`.

## Commands and results

| Command                                                                                                                       | Exit | Result                                                            |
| ----------------------------------------------------------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------- |
| `mise x -- pnpm exec tsc -b`                                                                                                  | 0    |                                                                   |
| `mise run ts:lint`                                                                                                            | 0    | oxlint type-aware, deny warnings                                  |
| `pnpm exec oxfmt --check` on every changed file                                                                               | 0    | 19 files                                                          |
| `typos` on the new files                                                                                                      | 0    |                                                                   |
| `taplo fmt --check mise.toml`                                                                                                 | 0    |                                                                   |
| `mise x -- pnpm exec vitest run --project node packages/server-sdk packages/protocol packages/cli`                            | 0    | 50 files passed, 2 skipped; 2109 tests passed, 108 skipped        |
| `mise x -- pnpm exec vitest run --project react-sdk`                                                                          | 0    | 15 files, 585 tests                                               |
| `ONBOARDING_COLD=1 mise run onboarding:smoke`                                                                                 | 0    | 7/7 checks, 10.1 s                                                |
| `mise run onboarding:smoke` (prepared)                                                                                        | 0    | 7/7 checks, 5.2 s                                                 |
| TS 5.9.3 against the installed declarations (`bundler`, `nodenext` and `node16` resolution, `skipLibCheck: false`), throwaway | 0    | The `.ts` specifiers kept in the `.d.ts` files resolve to `.d.ts` |

Earlier failing iterations, all fixed:

- The first tarball check found shipped tests, 56 orphaned outputs and `vitest` imports (see
  friction F1 to F3).
- The first browser run threw `React is not defined` (F12).
- The first contract export threw `slotRoute.allowedOrigins must be a non-empty array` (F13).

## Measured setup time

The harness measures each phase with `performance.now()`. Wall clock on this WSL2 host steps (see
the M0 report), so the harness numbers are authoritative.

| Phase                                              | Cold (empty npm cache), ms | Prepared (warm npm cache), ms |
| -------------------------------------------------- | -------------------------- | ----------------------------- |
| Runtime binary (`cargo build`, already up to date) | 173                        | 157                           |
| SDK build and pack (4 tarballs)                    | 326                        | 291                           |
| Tarball checks                                     | 57                         | 56                            |
| Copy template and fixture                          | 17                         | 18                            |
| `npm install` (24 packages incl. dev tools)        | 4606                       | 1963                          |
| Typecheck against installed `.d.ts`                | 522                        | 519                           |
| Client bundle                                      | 128                        | 138                           |
| CLI from its tarball                               | 235                        | 244                           |
| Export contract and pin config                     | 542                        | 548                           |
| Start runtime sidecar (to healthy)                 | 310                        | 126                           |
| Start host                                         | 306                        | 261                           |
| Smoke in Chromium (7 checks)                       | 779                        | 809                           |
| **Total**                                          | **10099**                  | **5206**                      |

"Cold" here means a fresh app directory and an empty npm cache. It does not include these
prerequisites, which are outside the adopter's install:

- **Compiling the runtime from scratch.** A Rust toolchain build from a clean `target/` was not
  run, to keep to one Rust build at a time on this machine. The adopter has no prebuilt binary or
  image to download (F16).
- **Downloading Chromium.** That is for the smoke harness only.

**First rendered extension, by a person or an agent.** A coding agent that had read the repo docs
took about 7 minutes from the first `pnpm pack` to the first rendered panel in the outside app.
It needed no support. Two self-diagnosed fixes were needed on the way (F12, F13). The run is not
measured against the section 10 target of 15 minutes, because that target is for a developer
unfamiliar with Eachform. That trial is still to do.

## Steps, services, variables, credentials

**Install and integration steps for the adopter, cold (11):**

1. Obtain the SDK tarballs. Today they are built and packed from the monorepo; a registry would
   make this step part of step 2.
2. Run `npm install` for `@eachform/server`, `@eachform/react` and `@eachform/protocol` with
   `overrides`, plus React.
3. Write the server module: `createEachformServer`, one resource, one slot.
4. Mount the slot route. A host that does not use Fetch also writes a node:http-to-Fetch adapter.
5. Render `<EachformSlot>` and set the bundler to the automatic JSX runtime.
6. Export the contract.
7. Obtain a verified feature bundle and write `eachform.local.json` (installation and grants).
8. Pin the config's digests.
9. Obtain the runtime binary. Today that means `cargo` in the monorepo, or a Docker image built
   from it.
10. Generate the HMAC key, then start the runtime with `EACHFORM_RUNTIME_KEYS`, `--config` and
    `--listen`.
11. Set the host's environment and start the host. Then open the page.

**Prepared (8):** a registry, the runtime binary and the fixture are available, so steps 1 and 9
disappear and steps 7 and 8 become one config edit.

Of these steps:

- Four are host code: steps 3, 4, 5 and 6.
- Five are Eachform provisioning: steps 1, 7, 8, 9 and 10.
- None is a Level 2 to 4 step. There is no storage, migration, action, audit sink, guard, hook,
  control plane, Postgres or S3.

| Item                     | Sidecar path (supported)                                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Processes                | Host, plus `eachform-runtime` (local mode)                                                                                 |
| Host environment         | `APP_ORIGIN`, `EACHFORM_RUNTIME_URL`, `EACHFORM_RUNTIME_KEY_ID`, `EACHFORM_RUNTIME_SECRET` (4)                             |
| Runtime environment      | `EACHFORM_RUNTIME_KEYS=id:hex` (1), plus `--config` and `--listen`                                                         |
| Credentials              | One shared HMAC secret (32 random bytes, generated per run), the same in both processes                                    |
| Files the adopter writes | `eachform.local.json` (13 lines) and the exported `contract.json`. The fixture's `manifest.json` and UI tree are copied in |
| Infrastructure           | None besides the two processes. No database, object store or control plane                                                 |

## Handwritten integration code

The count is of non-blank, non-comment lines, following the section 10 rules.

| Category                                       | Lines    | Where                                                                                                                                                                                                                           |
| ---------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Host glue (counts toward the < 100 target)** | **93**   | `src/eachform.ts` 57 (config, resource with two JSON Schemas, slot); `src/client.tsx` 7; `src/server.ts` 26 (Fetch adapter 16, import 1, slot route 3, slot element 1, client-bundle serving 5); `scripts/export-contract.ts` 3 |
| Host package config                            | 8        | `package.json`: three SDK dependencies, four `overrides` lines, `--jsx=automatic`                                                                                                                                               |
| Operator tooling (would be a CLI command)      | 23 + 13  | `scripts/pin-runtime-config.ts`, `eachform/eachform.local.json`                                                                                                                                                                 |
| Domain adapters and host app (excluded)        | 113      | `src/app.ts` 51 (users, jobs, sessions, `findJobForUser`), the rest of `src/server.ts` 62                                                                                                                                       |
| Smoke harness (excluded)                       | 89 + 344 | `smoke/smoke.ts`; `scripts/onboarding-smoke.ts` (packing, tarball checks, orchestration)                                                                                                                                        |

For comparison, `docs/phase1/integration-report.md` and `docs/phase2/integration-report.md`
reported 203 and 258 lines of glue. Those counts used different rules and covered guards,
storage and actions, so they are not directly comparable.

## Friction points and disposition

| #   | Friction                                                                                                                                                                                                                                                                                                       | Disposition                                                                                                                                                                                                                 |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | Tarballs shipped compiled tests (`*.test.js`/`.d.ts`), react's `dist/test/` declarations and `.tsbuildinfo`. The react tarball had 95 test files out of 162                                                                                                                                                    | **Fixed.** `files` negations in all four packages. `packaging.test.ts` asserts them. The tarball check rejects them                                                                                                         |
| F2  | `tsc -b` never removes outputs of renamed or deleted modules, and `files: ["dist"]` shipped them. There were 56 orphaned files, for example react `adaptive-slot.*` and server `phase2-draft.*`, `wire-draft.*`, `protocol-signing.*` and `storage/compat.*`. Some import the nonexistent `@adaptive/protocol` | **Fixed in the pack path.** The orchestrator deletes outputs that have no source before packing and lists them. The tarball check fails on any unresolved import. **Deferred:** a clean release build in package publishing |
| F3  | The server tarball shipped internal test helpers (`test-setup`, `test-phase2`, `test-pki`, `test-cold-start`, `testing`) that import the undeclared `vitest`. The protocol tarball shipped its `testing` helper too                                                                                            | **Fixed.** They are excluded. `test-clock` still ships because the public `./testing` entry imports it                                                                                                                      |
| F4  | Packed `exports` named the workspace-only `@eachform/source` condition, pointing at `./src/*.ts`, which is not in the tarball                                                                                                                                                                                  | **Fixed.** `publishConfig.exports` (pnpm substitutes it at pack time) is the same map without that condition. `packaging.test.ts` keeps the two maps in sync, including key order (`types` first)                           |
| F5  | `workspace:*` and `catalog:` specifiers                                                                                                                                                                                                                                                                        | No issue: `pnpm pack` writes exact versions, for example `"@eachform/protocol": "0.0.0"` and `"ajv": "8.20.0"`. The tarball check guards it                                                                                 |
| F6  | `@eachform/protocol@0.0.0` (and `@eachform/server` for the CLI) is a transitive dependency that is not on any registry. The `@eachform` scope is unclaimed on npm (`npm view @eachform/protocol` returns 404), which is a dependency-confusion risk. The app must list the tarball and pin it with `overrides` | **Documented** (quickstart and template). **Deferred:** claim the scope or use a private registry, and publish mutually versioned packages                                                                                  |
| F7  | Packages are `private: true` at `0.0.0`, so they cannot be published                                                                                                                                                                                                                                           | **Deferred** to package registry automation, which the plan defers                                                                                                                                                          |
| F8  | No `engines` field. The server README says Node ≥ 26, but only 26.14.0 was exercised                                                                                                                                                                                                                           | **Deferred.** Add `engines` with a Node version matrix test                                                                                                                                                                 |
| F9  | `.js.map` and `.d.ts.map` reference `../src`, which is not shipped. Harmless for Node and esbuild; some bundlers warn                                                                                                                                                                                          | **Deferred.** Either ship `src` or drop the maps                                                                                                                                                                            |
| F10 | Declarations keep `.ts` import specifiers (`rewriteRelativeImportExtensions`)                                                                                                                                                                                                                                  | No change. Verified with TS 7.0.2 and TS 5.9.3 (`bundler`, `nodenext`, `node16`) with `skipLibCheck: false`                                                                                                                 |
| F11 | The SDK exposes a Fetch `(Request) => Response` handler only. A node:http or Express host writes its own adapter (16 lines, including `duplex: 'half'` streaming so the SDK's body limit applies)                                                                                                              | **Deferred.** A `toNodeHandler` helper or a generated route adapter (plan 5.2)                                                                                                                                              |
| F12 | esbuild defaults to the classic JSX transform, so the browser threw `React is not defined` with an empty slot and no server-side signal                                                                                                                                                                        | **Host config** (`--jsx=automatic` in the template). **Deferred:** a bundler-requirements note in the quickstart                                                                                                            |
| F13 | `slotRoute.allowedOrigins: []` throws at construction, so exporting the contract needs `APP_ORIGIN` or a conditional `slotRoute`. The export then warns `eachform.slot.origins_not_configured`                                                                                                                 | **Template** spreads `slotRoute` conditionally. **Deferred:** a contract-export path that does not configure routes                                                                                                         |
| F14 | Assembling and pinning `eachform.local.json` has no CLI command. Each host writes a pin script; the reference app has its own copy (`pin-runtime-config.ts`)                                                                                                                                                   | **Deferred:** an `eachform` CLI command                                                                                                                                                                                     |
| F15 | There is no local-mode way to obtain a verified declarative bundle outside the monorepo. The trial copied `infra/runtime/example`                                                                                                                                                                              | **Deferred:** a CLI fetch or install of a dev fixture                                                                                                                                                                       |
| F16 | The runtime is available only by building it with the repo's Rust toolchain, or as a Docker image built from the repo (`mise run runtime:image`). No binary or image is published. This is the largest cold cost for an outside adopter                                                                        | **Deferred:** publish an image or binary. Automate provisioning (plan: "keep the sidecar and automate provisioning first")                                                                                                  |
| F17 | Four host variables, one runtime variable and one shared secret, written consistently into two processes                                                                                                                                                                                                       | **Deferred:** a single generated env and config step                                                                                                                                                                        |
| F18 | Ordinary authorization denials log at `warn` on every page view (`eachform.slot.panel_dropped`, reason `unauthorized`), so a user without access produces warning noise                                                                                                                                        | **Deferred:** consider `info` for `unauthorized` and `not_found`                                                                                                                                                            |
| F19 | On this WSL2 host a connect to a closed loopback port gets no RST: it stays in SYN-SENT                                                                                                                                                                                                                        | **Harness only:** probe and readiness timeouts                                                                                                                                                                              |
| F20 | mise loads the repo `.env` (`APP_ORIGIN`, `EACHFORM_RUNTIME_KEYS`, `RUNTIME_PORT`) into anything run under it                                                                                                                                                                                                  | **Harness only:** the outside app runs with a scrubbed environment                                                                                                                                                          |

## SDK-local resolution experiment

The experiment was time-boxed to 60 minutes and used about 20.

**Prototype.** The prototype (about 80 lines) ran in a throwaway copy of the outside app and is not committed.
In the host process, it:

1. Parses the same pinned `eachform.local.json`, the contract and the manifest with
   `@eachform/protocol` (`parseDocument`).
2. Checks `contractDigest` and `manifestDigest`, and each UI file's manifest digest (`digestBytes`
   or `digestJson`).
3. Checks the manifest's slot and resource requirements against the contract.
4. Checks that grants are a subset of the manifest permissions, and that the manifest permissions
   are a subset of the contract permissions.
5. Allows only Level 1 bundles: no hooks, logic, storage or actions.
6. Serves the resulting panels per trusted tenant to the unchanged SDK through
   `@eachform/server/testing`'s `startFakeRuntime`. That is a signed loopback endpoint inside the
   process. Each slot call checks the slot's and the resources' permissions against the
   installation's grants, as the runtime's `panel_for` does.

**Results:**

- The same 7 smoke checks passed against it.
- A tampered UI tree was refused by both the prototype (`ui digest`) and the sidecar
  (`does not match its manifest digest`).
- Startup took about 210 ms in process. The sidecar was healthy in 117 to 134 ms.

| Dimension                                                                                                 | Sidecar (local mode)                                                            | SDK-local prototype                                                                                 |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Setup steps (cold / prepared)                                                                             | 11 / 8                                                                          | 9 / 7 (no runtime binary, no key or second process)                                                 |
| Processes                                                                                                 | 2                                                                               | 1                                                                                                   |
| Host env vars                                                                                             | 4                                                                               | 1 (`APP_ORIGIN`), plus the config path                                                              |
| Credentials                                                                                               | 1 shared HMAC secret                                                            | None persisted (an ephemeral in-process key)                                                        |
| Toolchain or artifact the adopter must obtain                                                             | Runtime binary (Rust build or a self-built image)                               | None beyond npm                                                                                     |
| Startup to ready                                                                                          | 117–134 ms (process)                                                            | ~210 ms (in process, includes Ajv compile)                                                          |
| Host authorization, trusted tenant and actor                                                              | Unchanged: the SDK's `resolveContext`, resource `authorize` and slot allowlists | Unchanged (same SDK code path)                                                                      |
| Contract and manifest pins, UI digests                                                                    | Yes (Rust loader, rules 4 and 7)                                                | Yes, re-implemented in TS                                                                           |
| Version ranges (`requires` against the contract)                                                          | Full semver (`eachform_protocol::semver`)                                       | **Caret-only approximation.** The TS protocol package has no semver, so its policy semantics differ |
| Path containment, `O_NOFOLLOW`, size caps (rule 2)                                                        | Yes                                                                             | No                                                                                                  |
| Schema compile and servable-panel checks (rules 3, 5, 9)                                                  | Yes                                                                             | Partly. The fake validates its answer as a `slot-resolution`; there is no load-time check           |
| Kill switch, reload, `installation_state_unknown`, panel and byte caps                                    | Yes                                                                             | No                                                                                                  |
| Managed mode: signed snapshots (SLH-DSA trust root), leases (`notAfter`), revocation, environment binding | Yes (`crates/runtime/src/managed`)                                              | No. The SDK verifies only the installation index, for the guard outage bypass                       |
| Transport used                                                                                            | Production runtime client to a separate process                                 | A **test-only** module (`/testing`) as the transport                                                |

**Recommendation.** Keep the sidecar as the supported Level 1 path for M2. Do not add an SDK-local
resolver in this slice. For declarative Level 1 the prototype shows that local resolution is
mechanically easy, and isolation is not the blocker, because no feature code runs and resources
stay in the host either way. Safe local resolution is blocked by verification and lifecycle
parity:

- semver, path and size rules, and servable checks would each exist in two languages with no
  shared conformance gate;
- signed install-scoped artifacts, leases and revocation exist only in the Rust managed loader;
- the only in-process transport is a test module.

Doing it properly is work beyond this slice:

1. Specify the local and managed loader rules as protocol conformance fixtures
   (`protocol/fixtures`) that both the Rust loader and a TS loader in `@eachform/protocol` must
   accept or refuse identically. Seed them from `crates/runtime/tests/fixtures/*`.
2. Port semver and the snapshot, lease and revocation verification behind that gate.
3. Add a production in-process resolution port to the SDK in place of the HTTP hop.

Until then, the setup gap is better closed on the sidecar side: publish a runtime image or
binary (F16), and add one CLI command that assembles, pins and starts a dev config (F14, F15,
F17). Most of the sidecar's extra cost here is distribution, not runtime semantics. Revisit with
the managed-resolver candidate at the M2 decision gate.

## Files

Commit the SDK packaging fixes separately from the onboarding harness and this report.

**SDK packaging fixes:**

- `packages/protocol/package.json`, `packages/server-sdk/package.json`,
  `packages/react-sdk/package.json`, `packages/cli/package.json`: `files` exclusions and
  `publishConfig.exports`.
- `packages/server-sdk/src/packaging.test.ts` (new).

**Onboarding harness and docs:**

- `examples/independent-host/**` (new).
- `scripts/onboarding-smoke.ts` (new).
- `mise.toml`: the `onboarding:smoke` task only.
- `docs/quickstart.md`: packaging note.
- `docs/phase0/m2-sdk-onboarding-trial.md` (this report).

The orchestrator deletes orphaned outputs from the gitignored `packages/*/dist/` on every run.

## What remains for M2

- **Measure people, not just the harness.** Repeat the trial with a developer unfamiliar with
  Eachform and with a coding agent that has no repo context. Record the cold stopwatch from
  package discovery, decisions and support interventions (section 10).
- **Distribution.** Claim the `@eachform` scope or set up a private registry, and publish
  mutually versioned packages through a clean release build (F2, F6, F7). Publish the runtime
  image or binary (F16).
- **Guided setup.** Add CLI commands for dev config assembly and pinning and for fixture install
  (F14, F15, F17). Add a framework adapter or `toNodeHandler` (F11). Document bundler
  requirements (F12).
- **Managed resolution.** Run the managed-resolver Level 1 candidate and the decision gate before
  promoting any deployment into a quickstart. If SDK-local is pursued, start with the shared
  loader conformance fixtures.
- **Studio and Level 2.** The Studio entry on the independent host, then Level 2 pages,
  navigation, collections and scoped list and detail views (M2 exit evidence), on the same
  `acme-jobs` app and tenant IDs.
