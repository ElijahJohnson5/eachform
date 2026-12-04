# M2 slice 2: one-command local runtime for the independent host

Second M2 slice (`docs/eachform-self-service-implementation-plan.md` section 5.2, "Guided setup and
coding-agent workflow" and "Deployment requirements by level"). Slice 1
(`m2-sdk-onboarding-trial.md`) showed that an app outside the monorepo can render a Level 1 panel
through the sidecar. It also showed that setting up the sidecar was the largest cost: a Rust
build, a hand-written pin script, a key and five variables (F14 to F17).

Goal of this slice: a developer who has never used Eachform starts a pinned runtime with one
documented command. They then render the authorized read-only panel in `examples/independent-host`,
outside the monorepo, without compiling Rust.

The sidecar is unchanged and runs in local mode, with its verification and host authorization.
This is Level 1 only: no storage, actions, guards, hooks, catalog, Studio authoring or SDK-local
resolution, and no change to mandatory guards.

Branch `wp/m2-slice2-dev-runtime`, based on `5db58d9` (slice 1, `wp/m2-sdk-onboarding`, not yet
merged). Same WSL2 machine and pins as slice 1: Node 26.14.0, npm 11.21.3, pnpm 12.25.1 and rustc
1.100.1. Docker Desktop 29.8.0 uses the containerd image store, linux/amd64. Buildx is v0.37.1.

## Commits

On `wp/m2-slice2-dev-runtime`, based on the unmerged slice 1 branch `wp/m2-sdk-onboarding`
(`5db58d9`):

| Commit    | What                                                          |
| --------- | ------------------------------------------------------------- |
| `dcf2f55` | Dev kit: pinned runtime image archive, SDK tarballs, manifest |
| `0c24bc4` | `eachform dev trust/up/status/down/pin`, refapp pin migration |
| `7ca4622` | Independent host and onboarding smoke follow the README       |
| `f2b68bb` | This report and the quickstart pointer                        |

## Design as built

### Artifact: the dev kit (provider side)

Running `mise run devkit:pack` (`scripts/devkit-pack.ts`) writes the kit to
`target/eachform-devkit/`:

| Path                                 | What                                                                                                                                                                                         |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime/eachform-runtime-image.tar` | The runtime image built from the unchanged `infra/runtime/Dockerfile` (distroless, non-root, base images pinned by digest), as a `docker load` archive. 21.6 MB                              |
| `sdk/eachform-*-0.0.0.tgz`           | The four SDK tarballs. The pack and tarball checks moved from the smoke test to `scripts/lib/sdk-pack.ts`                                                                                    |
| `fixtures/inspection-panel-demo/`    | The UI-only demo bundle, checked when the kit is packed (valid manifest, UI only, UI digests). Before, the trial copied `infra/runtime/example` (F15)                                        |
| `eachform-devkit.json`               | Version, git SHA and dirty flag; the image ID (config digest), manifest digest, platform, tag and the Dockerfile's base-image pins; SDK and fixture paths; the size and sha256 of every file |

The image is built with `docker buildx build --provenance=false --output
type=docker,dest=…,rewrite-timestamp=true` and `SOURCE_DATE_EPOCH=0`, like the build-worker image.
This writes the same archive format as `docker save`. The design called for `docker build` and
then `docker save`; buildx was used instead for two reasons. It writes the archive without loading
the image into the provider's Docker. It also gives reproducible timestamps and a single manifest
without an attestation.

The image turned out to be reproducible. A build in a new, empty BuildKit builder gave the same
config digest (`sha256:ff983bd4…`) and manifest digest (`sha256:5402bb6e…`) as the cached build.
The archive's own sha256 differs only by the tag name, which contains the git SHA.

### Pins in the app

`examples/independent-host/eachform.dev.json` is committed. It holds no secret: it names the kit
directory, the app's `eachform/eachform.local.json`, the kit fixtures to install, `runtimePort`
(7310) and `appOrigin` (`http://127.0.0.1:3310`).

`eachform dev trust` checks a kit against its own manifest: every file's size and sha256, the
image inside the archive and the fixtures. It then writes `pins` into that file:

- `runtimeImage.id`: the image config digest.
- `runtimeImage.archive`: the archive's sha256.
- The sha256 of each SDK tarball.
- The manifest digest of each fixture.

The developer reviews this change and commits it. From then on, `eachform dev up` checks the kit
against the pins:

1. It hashes the archive first and refuses a mismatch before anything reaches Docker.
2. It reads the archive with a small tar reader (`packages/cli/src/tar.ts`) and requires the
   pinned config digest.
3. It checks the SDK tarballs and each fixture's manifest and UI digests.
4. It checks that `node_modules/@eachform/*` holds exactly the files of the pinned tarballs, and
   that `package-lock.json` resolves every `@eachform` package from the kit.

**Deviation: an explicit `trust` step.** The template in the monorepo cannot commit real pin
values. Every runtime or SDK source change would make them stale, and the smoke test would need a
Docker build for every TypeScript change. So the first run records the pins, the same way a first
`npm install` records a lockfile, and every later run checks against them. In a real app the pins
are committed once per kit version.

**The image ID depends on the image store.** In Docker's classic image store, the image ID is the
config digest. In the containerd store (Docker Desktop's default here), it is the manifest digest,
and `docker image inspect <config digest>` answers "No such image". Both digests come from the
archive, whose checksum is pinned. `dev up` looks up both, loads the archive if neither is
present, and runs the container by whichever ID Docker reports, never by a tag.

**npm does not check `file:` tarballs.** npm 11.21.3 writes an `integrity` for a `file:` tarball
into `package-lock.json`. When the tarball was swapped for a different valid package, neither
`npm ci` nor `npm install` checked it, and both installed the swapped package without an error.
So the CLI checks the installed package against the pinned tarball itself (step 4 above).

The template's `.npmrc` sets `@eachform:registry=https://eachform-dev-kit-only.invalid/`, so a
missing `@eachform` package can never come from the unclaimed public scope (F6). It also sets
`ignore-scripts=true`. A missing tarball that `package.json` names fails at once with `ENOENT`. A
transitive `@eachform` dependency that no `overrides` entry covers fails with `ENOTFOUND` after
npm's default retries, about 70 s.

### `eachform dev` (packages/cli)

| Command                         | What                                                                                                                                                |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev trust [--kit <dir>]`       | Checks a kit and records its pins in `eachform.dev.json`                                                                                            |
| `dev up [--kit <dir>]`          | Prerequisites, pin checks, config assembly, key, image, container, health, `.eachform/dev.env`                                                      |
| `dev status`                    | Container and health (exit 1 when not healthy)                                                                                                      |
| `dev down [--purge]`            | Stops and removes the app's containers. Keeps `.eachform/` unless `--purge` is given                                                                |
| `dev pin <eachform.local.json>` | Pins a runtime config to its contract and manifests. Neither the template nor the reference app keeps its own copy of this pin logic any more (F14) |

`dev up` runs these steps in order:

1. **Checks Node and Docker.** It requires Node 26.14.0 or later. It runs `docker version` with a
   30 s timeout, so a missing CLI, a daemon it cannot reach and a hung daemon each give their own
   message. The image's platform must match the daemon's.
2. **Checks the pins** (above).
3. **Assembles the runtime config.** It writes `.eachform/runtime/` from the app's
   `eachform.local.json`, the exported contract, the app's own bundles and the kit fixtures.
   Then it pins `contractDigest` and `manifestDigest`. Files are 0644 and directories 0755, so the
   container's non-root user can read them.
4. **Creates or reuses the key.** On the first run it generates `.eachform/runtime-key`
   (`dev:<64 hex>`, mode 0600, in a 0700 directory that is refused if it is a symlink). Later runs
   reuse it. The key is never printed.
5. **Returns early if nothing changed.** It derives a fingerprint from the image ID, the pinned
   config, a hash of the key and the port, and stores it in a container label. If a container with
   the same fingerprint is running and healthy, `dev up` reports that and exits 0. Otherwise it
   removes this app's containers, which it finds by the label holding the app's real path.
6. **Checks the port, then loads the image.** It checks the port before a possibly slow image load
   (F19). The check is a bind test followed by a connect probe with a 1 s timeout. If Docker has
   neither image ID, it loads the archive.
7. **Starts the container.** The name is `eachform-dev-<12 hex of the app path>-<port>`. It uses
   the hardening flags from `infra/compose.runtime.yml`: `--read-only`, `--cap-drop ALL`,
   `--security-opt no-new-privileges:true`, `--pids-limit 512`, `--memory 1g` and
   `--stop-timeout 15`. The key comes from `--env-file .eachform/runtime.env` (mode 0600), not
   from the command line. The config is mounted read-only at `/etc/eachform`. The port is published
   as `127.0.0.1:<port>:7171`. There is no restart policy.
8. **Waits for health.** It polls `/v1/health` until `installationState` is `known`, with a 1 s
   timeout per request and 60 s in total. If the container exits during startup, or the 60 s run
   out, it prints the last 30 log lines and how to fix the problem.
9. **Writes `.eachform/dev.env`** (mode 0600) with `APP_ORIGIN`, `EACHFORM_RUNTIME_URL`,
   `EACHFORM_RUNTIME_KEY_ID` and `EACHFORM_RUNTIME_SECRET`.

### The app

The template's npm scripts:

| Script           | Runs                                                     |
| ---------------- | -------------------------------------------------------- |
| `eachform:trust` | `eachform dev trust`                                     |
| `eachform:up`    | contract export, then `eachform dev up`                  |
| `eachform:down`  | `eachform dev down`                                      |
| `start`          | client build, then `node --env-file=.eachform/dev.env …` |

The SDK dependencies are `file:eachform-devkit/sdk/…`. The `overrides` stay. The template also
has `.npmrc`, `.gitignore` (`eachform-devkit/`, `.eachform/`, the exported contract) and a README
whose "Run it" section a developer can follow unassisted. Its own pin script is deleted.

### The smoke test

`mise run onboarding:smoke` (`scripts/onboarding-smoke.ts`) runs these steps:

1. Builds the kit, unless `ONBOARDING_KIT` names one. In cold mode (`ONBOARDING_COLD=1`) it also
   removes the kit image from Docker and uses an empty npm cache.
2. Copies the template and the kit to a `mktemp` directory outside the repository.
3. Follows the README with a scrubbed environment: PATH, HOME, LANG, TMPDIR and the Docker
   variables only (F20). Neither cargo nor mise is on that PATH. The commands are `npm install`,
   `npm run eachform:trust`, `npm run eachform:up` and `npm start`.
4. Runs the same 7 Chromium checks as slice 1, unchanged.
5. Runs harness-only checks:
   - a typecheck against the installed `.d.ts` files;
   - the state file modes;
   - that the key never appears in the output;
   - that a second `eachform:up` reports "already running";
   - that `eachform dev status` reports healthy.
6. Runs `npm run eachform:down` and checks that the container is gone and the port is free.

Negative checks run before the first `eachform:up`, so in cold mode the image is still absent,
which proves nothing was loaded:

- **Tampered archive:** one byte flipped. The run is refused before `docker load`, and the image
  is still absent.
- **Docker daemon unreachable:** `DOCKER_HOST` points at a missing socket.
- **Docker CLI missing:** PATH holds only node and sh.
- **Runtime port taken:** a listener on 7310. Nothing is loaded or run.

## Commands and results

| Command                                                                                                | Exit | Result                                                    |
| ------------------------------------------------------------------------------------------------------ | ---- | --------------------------------------------------------- |
| `mise x -- pnpm exec tsc -b`                                                                           | 0    |                                                           |
| `mise run ts:lint`                                                                                     | 0    | oxlint type-aware, deny warnings                          |
| `pnpm exec oxfmt --check` on the changed files                                                         | 0    |                                                           |
| `mise run repo:lint`                                                                                   | 0    | typos, taplo, actionlint                                  |
| `mise x -- pnpm exec vitest run --project node packages/cli packages/server-sdk/src/packaging.test.ts` | 0    | 6 files, 81 tests (new `dev.test.ts`: 19 tests)           |
| `mise run devkit:pack` (cached)                                                                        | 0    | 3.3 s                                                     |
| `ONBOARDING_COLD=1 mise run onboarding:smoke`                                                          | 0    | 7/7 smoke checks, 8 more checks; 8.0 s to the first panel |
| `mise run onboarding:smoke` (prepared)                                                                 | 0    | 7/7 + 8; 5.0 s to the first panel                         |
| `mise run refapp:test` (the reference app now pins with `eachform dev pin`)                            | 0    | 110/110                                                   |
| `mise run e2e`                                                                                         | 0    | 43/43                                                     |

Rerun by the lead on the committed tree (`f2b68bb`), one command at a time:

| Command                                                                                                                    | Exit | Result                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Clean clone of the branch (no untracked files), `cp .env.example .env`, `pnpm install --frozen-lockfile`, `mise run check` | 0    | The two untracked plan documents are absent, so `ts:fmt` passes. rust:test 359/359, ts:test 2901 passed / 109 skipped, protocol features 67/67 |
| `ONBOARDING_COLD=1 mise run onboarding:smoke`                                                                              | 0    | 7/7 Chromium checks, 4/4 refusals, state, idempotency and cleanup checks; 7.9 s to the first panel (`eachform:up` 2.3 s)                       |
| `mise run onboarding:smoke`                                                                                                | 0    | Same checks; 5.0 s to the first panel (`eachform:up` 1.3 s)                                                                                    |
| `mise run refapp:test`                                                                                                     | 0    | 110/110                                                                                                                                        |
| `mise run e2e`                                                                                                             | 0    | 43/43                                                                                                                                          |

Failures on the way, all fixed:

- `npm run` in a PATH without bash failed, because mise's `npm` is a bash wrapper, and npm needs
  `sh`. The Docker-CLI-missing check now runs npm's own entry point with a PATH that holds node
  and sh only.
- A test fake did not narrow a union, which `tsc -b` caught (vitest had passed).

## Measurements

Times come from `performance.now()` in the harness (`target/onboarding-smoke/last-*.json`).
**Time to the first panel** is the sum of the developer's phases (copy, install, trust, up,
start) plus the first Chromium check (alice's panel). It excludes the browser launch.

| Phase                                      | Cold, ms             | Prepared, ms  |
| ------------------------------------------ | -------------------- | ------------- |
| Get the app and the kit (copy)             | 34                   | 25            |
| `npm install` (24 packages, from the kit)  | 4684 (empty cache)   | 2819          |
| `npm run eachform:trust`                   | 259                  | 255           |
| `npm run eachform:up`                      | 2366                 | 1329          |
| - Node and Docker checks                   | 31                   | 34            |
| - kit pin checks, including `node_modules` | 137                  | 144           |
| - config assembled and pinned              | 30                   | 31            |
| - runtime image                            | 1148 (`docker load`) | 120 (present) |
| - container started                        | 435                  | 378           |
| - healthy                                  | 215                  | 217           |
| `npm start` (client build, host listening) | 494                  | 491           |
| First authorized panel in Chromium         | 129                  | 124           |
| **Time to the first panel**                | **7966**             | **5043**      |

The remaining phases are not part of the developer's path:

| Phase                        | Cold, ms | Prepared, ms |
| ---------------------------- | -------- | ------------ |
| Negative checks              | 2058     | 2034         |
| Smoke, 7 checks              | 771      | 790          |
| Typecheck                    | 496      | 535          |
| Idempotency and state checks | 933      | 988          |
| Down and cleanup check       | 767      | 782          |

A restart for a developer who already has the kit, the pins and `node_modules` (`eachform:up`
then `npm start`) takes about 1.8 s.

Building the kit is provider time and is reported separately:

| Kit build                                                                                              | Time                                                   |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| Cached (no source change)                                                                              | 2.4 to 3.3 s                                           |
| Workspace crates recompiled in Docker, dependencies in the BuildKit cache (first build on this branch) | 80.7 s (cargo 75 s)                                    |
| From scratch: a new empty BuildKit builder, base images pulled, 200 crates compiled                    | 146 s (cargo 112 s); same image ID and manifest digest |

The SDK build, pack and checks take about 0.4 s of that.

### Compared with slice 1

| Measure                                     | Slice 1                                                                                 | Slice 2                                                                                                                                               |
| ------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Harness time, cold / prepared               | 10.1 / 5.2 s, total of every phase                                                      | 8.0 / 5.0 s to the first panel (developer phases only)                                                                                                |
| What the time excluded                      | Compiling the runtime (`cargo build` was already up to date, 173 ms), Chromium download | Kit build (provider: 2.4 s cached, 81 s incremental, 146 s from scratch, above), Chromium download                                                    |
| Runtime in the cold path                    | Already-built binary                                                                    | `docker load` of a 21.6 MB archive (1.1 s) and a container start (0.4 s)                                                                              |
| Steps, template (host code already written) | Not reported (the harness ran them)                                                     | Cold 6: copy the kit, `npm install`, `eachform:trust`, `eachform:up`, `npm start`, open the URL. Prepared 3: `eachform:up`, `npm start`, open the URL |
| Steps, integration from scratch             | Cold 11, prepared 8                                                                     | Cold 9, prepared 8. Details below                                                                                                                     |
| Prerequisites                               | Node 26.14, the Rust toolchain or a self-built image, the monorepo                      | Node 26.14, Docker (running), the kit. No Rust, no monorepo                                                                                           |
| Services and processes                      | Host and runtime binary                                                                 | Host and runtime container, on the Docker daemon                                                                                                      |
| Variables the developer sets                | 5 (4 host, 1 runtime) and 2 flags                                                       | 0. `eachform:up` writes `.eachform/dev.env`, and `npm start` reads it                                                                                 |
| Credentials handled by hand                 | 1 shared HMAC secret, generated and copied into two processes                           | 0. A per-checkout key is generated once, mode 0600, never printed                                                                                     |
| Host glue (counts toward < 100)             | 93                                                                                      | 93, unchanged                                                                                                                                         |
| Host package config                         | 8 (`package.json`)                                                                      | 17: `package.json` 13, `.npmrc` 1, `.gitignore` 3                                                                                                     |
| Operator tooling code                       | 23 (pin script)                                                                         | 0. Pinning is in the CLI                                                                                                                              |
| Config the developer writes                 | `eachform.local.json` 13                                                                | `eachform.local.json` 13 and `eachform.dev.json` 5 settings                                                                                           |
| Generated                                   | none                                                                                    | Contract, `pins` (written by `trust`, committed), `.eachform/*`                                                                                       |

How the integration from scratch counts (cold, 9 steps):

1. Get the kit.
2. `npm install` with `file:` dependencies, `overrides` and `.npmrc`.
3. Write the server module.
4. Mount the slot route.
5. Render `<EachformSlot>`.
6. Write `eachform.local.json` and `eachform.dev.json`.
7. `eachform:trust`.
8. `eachform:up`, which replaces slice 1's contract export, pinning, key, runtime start and
   environment steps.
9. `npm start`.

A teammate on an app that already has the integration and committed pins needs 4 steps: get the
kit, `npm install`, `eachform:up`, `npm start`. Lines are counted as non-blank, non-comment lines,
as in slice 1. The `package.json` count is: three SDK dependencies and the CLI, four `overrides`
lines, `--jsx=automatic`, three `eachform:*` scripts and `--env-file` in `start`.

## Friction disposition

| #   | Slice 1 friction                                  | Now                                                                                                                                                                                                               |
| --- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F6  | Unclaimed `@eachform` npm scope                   | **Mitigated.** `.npmrc` sends the scope to a `.invalid` registry. `dev up` refuses `@eachform` packages that do not come from the pinned kit tarballs. **Deferred:** claim the scope or set up a private registry |
| F8  | No `engines`, Node matrix                         | `dev up` requires Node 26.14.0 or later, with an actionable error. A Node version matrix is still deferred                                                                                                        |
| F13 | Contract export warns without `APP_ORIGIN`        | **Still visible:** every `eachform:up` prints `eachform.slot.origins_not_configured` during the export. Deferred                                                                                                  |
| F14 | No CLI pin command; two copies of the pin script  | **Fixed:** `eachform dev pin` and the assembly in `dev up`. The template's and the reference app's scripts are deleted, and `refapp:runtime-config` calls the CLI                                                 |
| F15 | No way to get a verified fixture outside the repo | **Fixed for the trial:** the kit carries it, checked when packed and pinned by manifest digest. Fetching from a registry is deferred                                                                              |
| F16 | Runtime only from a Rust build                    | **Fixed locally:** the image archive in the kit; the developer never compiles. **Deferred:** publish the image (by digest) to a registry                                                                          |
| F17 | Five variables and one secret by hand             | **Fixed:** none by hand                                                                                                                                                                                           |
| F18 | `panel_dropped` warnings for ordinary denials     | Still visible in the host log during the smoke                                                                                                                                                                    |
| F19 | Closed loopback port hangs in SYN-SENT            | **Handled in the CLI:** a bind test, then a connect probe with a 1 s timeout, and health polling with a 1 s timeout per request                                                                                   |
| F20 | mise `.env` leaks into the trial                  | Still handled by the harness (scrubbed environment)                                                                                                                                                               |

Findings in this slice:

| #   | Finding                                                                                                                        | Disposition                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| S1  | With the containerd image store, the image ID is the manifest digest, and Docker cannot look the image up by its config digest | Handled: both digests come from the pinned archive                                                             |
| S2  | npm 11 does not check the lockfile `integrity` of `file:` tarballs                                                             | Handled: `dev up` compares `node_modules` with the pinned tarballs                                             |
| S3  | The runtime image is bit-reproducible across BuildKit builders                                                                 | Anyone can rebuild the image at the recorded commit and compare its ID. Signing the kit manifest is still open |
| S4  | `docker run --env-file` puts the dev key in the container config, so `docker inspect` shows it to anyone with Docker access    | Accepted for a local dev credential (Docker access is root-equivalent). Never printed or committed             |
| S5  | `trust` is trust on first use: it catches a damaged or inconsistent kit, not a substituted one                                 | Open question 2                                                                                                |
| S6  | The first `eachform:up` prints JSON warning lines from the SDK (F13) between the CLI's `ok` lines                              | Deferred with F13                                                                                              |

## Not covered

- Exercised only on WSL2 with Docker Desktop (containerd store, linux/amd64). Docker Engine on
  native Linux, macOS (which would need an arm64 kit; `dev up` refuses a platform mismatch) and
  Windows were not run. The classic-store path, where the image ID is the config digest, is
  covered by unit tests only.
- **Pending: the unassisted trial.** No developer unfamiliar with Eachform was available in this
  slice, so section 10's 15-minute measure is still open. The runs above are clean-room runs by
  the harness (a fresh directory outside the repo, a scrubbed environment, only the README's
  commands), not a person. For the trial, hand over `eachform-devkit/` and
  `examples/independent-host/` and ask them to follow `examples/independent-host/README.md`
  ("Run it") without help, timing it from the first command to alice's panel and noting every
  question and error.

## Decisions

The open questions from this slice were decided on 2026-12-03 and are recorded in
[ADR-0014](../adr/0014-development-runtime-kit.md):

1. **Trust step:** stays explicit (`eachform:trust`). An app commits its pins once, and teammates
   use the committed pins.
2. **Kit authenticity:** algorithm deferred. Before the kit goes beyond the internal trial, it must
   be verifiable against a trusted digest or signature before `npm install`; today the checks in
   `eachform:up` run after installation.
3. **Platforms:** an arm64 kit is built and tested when the first Apple Silicon tester is lined up.
4. **Distribution:** registries are deferred until the kit handoff is a bottleneck. Ownership of
   the `@eachform` npm scope must be verified before anything relies on public npm resolution.
5. **Restarts:** startup stays explicit; the dev runtime is a development process tied to a
   checkout.
