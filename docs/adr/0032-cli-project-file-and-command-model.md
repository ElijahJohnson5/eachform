# ADR-0032: CLI project file and command model

- **Status:** proposed
- **Date:** 2026-12-05
- **Spec refs:** adaptive experience plan §12 (E7), §12.5 (`doctor`), §3.4, §4.2; Phase 4 plan
  P4-C, P4-G, P4-O

## Context

Integrating Eachform and operating it from a terminal was clunky. The CLI had about 25 commands
that mirrored the internal lifecycle one step at a time (`contracts push`, `contracts activate`,
`feature push`, `build start`, `release approve`, `install`, …). Every one needed `--app` and
`--env`, and the output of one (a revision, a build id, a digest) had to be copied by hand into
the next. An app needed three project files (`eachform.dev.json`, an export script, the committed
exports) and five route files (slots, submit, pages, page-submit, Studio). There was no `init`,
`link` or `doctor`, so a provider engineer new to Eachform learned the wiring by reading the
reference app. Errors were sentences without a stable handle and without a next step.

## Decision

1. **One project file, `eachform.json`**, at the app's root (commands find it from any
   subdirectory). Every member is optional: `app`, `environment`, `apiUrl`, `origin`, `server`
   (the module that calls `createEachformServer`), `conditions`, `exports` (contract and catalog
   paths), `previews`, and `dev` (kit, config, fixtures, runtimePort, tenant, studioPath, pins). A
   JSON Schema ships with the CLI. Unknown keys are errors; paths must be relative and stay inside
   the app. `--app`/`--env` override it, then `EACHFORM_APP`/`EACHFORM_ENVIRONMENT`. The server
   SDK's `projectConfig()` reads the same file at run time (environment variables win, so one
   build serves every deployment).
2. **`apiUrl` never redirects a token.** The token stays bound to the URL it was stored with
   (`login`) or given with (`EACHFORM_API_URL`). When the project names another control plane,
   commands stop with `EF0162`; only `link` rewrites `apiUrl`, to the control plane you are
   logged in to. A cloned repository therefore cannot send your token elsewhere.
3. **Commands by intent, not by lifecycle step.** Integrators: `init` (dry run by default,
   `--apply` writes, never replaces a differing file without a yes), `link`, `dev`, `doctor`,
   `check [--candidate]`, `contracts sync`. Operators: `ship [dir] [--to <tenant>]` (push, build,
   wait, show, ask, approve exactly the digest shown, install), `features`, `status`, `rollback`,
   `disable`, `templates offer`, `reviews`, `policy`, `suites`, `evidence`, `plan`. The first help
   screen shows only the integrator commands; `help all` shows the rest.
4. **No copied digests by default; pinning for CI.** A command that changes something resolves
   its target from the control plane, prints a plain summary (feature, version, permissions,
   artifact, tenants), asks on a terminal and sends the digest it showed. `--digest` pins it (the
   command stops when the target produced anything else), `--yes` skips the question, and without
   a terminal and without `--yes` nothing changes (exit 2, `EF0003`), as `reviews approve` already
   did (ADR-0027). `status` and `templates offer` take a feature id: its latest (succeeded)
   build comes from the environment's build list (E7-d; the E7-b local `.eachform/builds.json`
   is gone), and the build is always fetched before acting. `rollback` and `disable` send the
   artifact they showed as `If-Match`; the control plane refuses (412, `EF0606`) when the
   installation moved in between.
5. **Stable error codes.** Every error and every `doctor` finding carries an `EF` code and one fix
   line (`packages/cli/src/codes.ts`): `EF00xx` command line, `EF01xx` host integration, `EF02xx`
   project file, `EF03xx` management API, `EF04xx` local development, `EF05xx` contracts and
   compatibility, `EF06xx` operating. Codes never change meaning. `--json` prints
   `{"error":{code,message,fix,traceId?}}` on stderr. Exit codes: 0, 1 failure, 2 usage; `check
   --candidate` uses 2 for "needs review" too (0 compatible, 1 incompatible).
6. **One release of aliases.** Every old command still works, does what it did and prints its new
   form on stderr. Pure renames (`suite` → `suites`, `evidence show` → `evidence`, `dev up` →
   `dev`) run the new command; the lifecycle steps keep their old behavior until removed.
   `eachform.dev.json` is still read by `dev`, with a note.
7. **The CLI asks the server module, not a script.** `check`, `contracts sync`, `dev` and `doctor`
   load the app's server module in a child Node process (`react-server` plus the project's
   conditions, the app's `.env` files, `server-only` stubbed, `tsconfig` paths) and call
   `describe()`, `exportContract()`, `exportCatalog()`, `contextFor()` (to test `resolveUser`),
   `runtimeHealth()` and the installation index. The module is the app's own code, run with the
   developer's privileges, as the per-app export script was.
8. **One route and a short host surface.** `eachform.handler(request)` serves every same-origin
   route under `basePath` (default `/api/eachform`): slots, submit, pages, page-submit and, with
   the `studio` option, the existing Studio relay (unchanged, or the host's own handlers). A Next.js
   app mounts it as `GET`/`POST` of `app/api/eachform/[...eachform]/route.ts`. `resolveUser`
   (`{ tenantId, id, role }` or `null`) is the short form of `resolveContext`. The four
   `handle…Request` methods stay for apps that route themselves.

## Alternatives considered

- **Keep the lifecycle commands and add a wrapper script.** It would hide the copying but keep
  the five concepts (draft, revision, build, approval, installation) on the first screen. The
  lifecycle stays available through `--json` output and the aliases for one release.
- **`apiUrl` in the project file selects the token's destination.** Convenient for teams with
  several control planes, but a repository could then redirect a developer's token. Refusing on
  mismatch costs one `eachform link` (or `EACHFORM_API_URL`) when switching.
- **A TypeScript loader or bundler in the CLI to read the server module.** Node 26 strips types
  natively and `module.registerHooks` covers the few resolution gaps (extensionless imports,
  `tsconfig` paths, `server-only`), so no dependency was added.
- **Prompt and CLI frameworks.** None is in the catalog; `node:util.parseArgs` and
  `node:readline` cover what is needed.
- **Report guard rollouts automatically from the SDK now.** The management API accepts guard
  rollout reports only from user tokens with the Install ability, so the SDK (which holds runtime
  and Studio broker credentials) cannot report. See Consequences.

## Consequences

- An integration is `init`, one function, `link`, `dev`, `doctor`. The reference app runs on the
  single route and `eachform.json`; `eachform check` replaces its export script for drift.
- Commands that change state do one more round trip (resolve, then act) and ask on terminals;
  scripts must pass `--yes` (and should pass `--digest`).
- `rollback` and `disable` act on the installation they just read and bind the change to it:
  `If-Match: "<artifact>"` (the request body is the closed protocol document
  `installation-change-request`, so the binding is the HTTP precondition, not a body field).
  Without the header the API behaves as before (the Console does not send it).
- `--local` (a local control plane for `dev`) is ADR-0034.

## Amendment (E7-d, 2026-12-05): the control-plane APIs the CLI needed

The gaps E7-b listed are closed by management APIs, all under `/api/v1`, CLI token, organization
of the token (another organization's app or environment is the same 404 as a missing one):

| Route                                       | Scope / role                                                | Request → response                                                                                                                                                                                                                   |
| ------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /apps`                                 | any member                                                  | → `{ organization, role, canCreate, apps: [{ slug, name, environments: [{ id, name, isTest, leaseSeconds }] }] }`                                                                                                                    |
| `POST /apps`                                | `apps:write`, owner                                         | `{ slug, name? }` → 201 the app; 409 when the slug exists                                                                                                                                                                            |
| `GET /apps/{app}`                           | any member                                                  | → one app as above                                                                                                                                                                                                                   |
| `POST /apps/{app}/environments`             | `apps:write`, owner                                         | `{ name, isTest? (default true), leaseSeconds? }` → 201; 409 when it exists                                                                                                                                                          |
| `GET …/environments/{env}/builds`           | any member                                                  | `?feature=&status=&limit=(1–100, 20)&cursor=` → `{ data: [{ id, feature, revision, state, attempts, artifactDigest, version, createdAt, finishedAt }], next_cursor, … }`, newest first; Studio (tenant-scoped) builds are not listed |
| `GET …/environments/{env}/tenants`          | any member                                                  | → `{ app, environment, tenants: [{ id, externalId, name, studioEnabled, createdAt }] }`                                                                                                                                              |
| `PUT …/environments/{env}/tenants/{tenant}` | `installations:write` (+ `apps:write`, owner, for `studio`) | `{ name?, studio? }` → 201 mapped, 200 already; test environments only (409 `not_a_test_environment`)                                                                                                                                |

`apps:write` is a new user-token scope (owners; `ManageEnvironments`). Creating goes through the
Console's actions (validation, audit). The CLI uses them as follows:

- `link` lists the apps and environments and asks on a terminal (numbered menu; owners with
  `apps:write` can create an app or a test environment from it, `--create` in scripts). Without a
  terminal it takes `--app`/`--env` and names what exists (`EF0161`, `EF0163`).
- `status` and `templates offer` use the build list; `ship` keeps no local log.
- `doctor` checks the dev tenant for real (`EF0164` unmapped, a warning when Studio is off);
  `dev` maps `dev.tenant` after the contract sync (with Studio when the token may, else
  without), and leaves a non-test environment to the Console.
- Guard rollouts reported by the SDK: ADR-0021's amendment (the Studio broker with the
  `guard-rollouts:report` scope); `eachform guard-rollout report` stays the operator's override.

Verified by `apps/management/tests/cli_apis.rs`, `installation_binding.rs`,
`guard_rollout_hosts.rs`, `packages/cli/src/control-plane.test.ts` and the outside-the-repo run
in `docs/phase4/e7d-cli-apis-evidence.md`.

## Verification

- `packages/cli/src/*.test.ts`: project file loading and errors, `--app`/`--env` resolution, the
  `EF0162` refusal, summary and confirmation for `ship`, `rollback` and `disable` (exit 2 without a
  terminal or `--yes`, nothing sent on no), `--digest` pinning, aliases and their notes, the help
  screens, `init` dry run and apply, and `doctor` codes with a fake probe plus a real probe of a
  server module in a child process.
- `packages/server-sdk/src/server-handler.test.ts` and `project-config.test.ts`: the dispatcher
  and `projectConfig()`.
- The reference app's suite (`mise run refapp:test`) and build on the single route.
- `init --apply` in a fresh `create-next-app` outside the repository, followed by `doctor`:
  `docs/phase4/e7b-cli-evidence.md`.
