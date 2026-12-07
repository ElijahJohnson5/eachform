# @eachform/cli

`eachform` is the command-line client for adding Eachform to an app and operating it: `init`,
`link`, `dev`, `doctor`, `check` and `contracts sync` for the integrator; `ship`, `features`,
`status`, `rollback`, `disable`, `templates offer`, `reviews`, `policy`, `suites`, `evidence` and
`plan` for the operator (ADR-0032; `eachform help all` lists them). It talks to the control plane's
management API (`/api/v1`, [docs/phase3/management.md](../../docs/phase3/management.md)) and runs
the local dev runtime. Node ≥ 26. It depends on the workspace's `@eachform/protocol`,
`@eachform/server` (TLS settings) and `@eachform/authoring` (the plan checker and lowering behind
`eachform plan check|build`). Hosts import Studio authoring from `@eachform/authoring`, not from
the CLI. The quickstart is [docs/quickstart.md](../../docs/quickstart.md).

## The project file

`eachform.json` (at the app's root; commands find it from any subdirectory) says which app and
environment the directory belongs to and where things are. Every member is optional; `init`
writes it and `link` fills in the app. Editors validate it against `eachform.schema.json`.
`server` is the TS server module, or a command for a server in another language (below).

```json
{
  "$schema": "./node_modules/@eachform/cli/eachform.schema.json",
  "app": "fieldservice",
  "environment": "development",
  "apiUrl": "https://control.example.com",
  "origin": "http://localhost:3000",
  "server": "src/eachform/server.ts",
  "conditions": [],
  "exports": { "contract": "eachform/contract.json", "catalog": "eachform/catalog.json" },
  "previews": "eachform/previews",
  "dev": {
    "kit": "../eachform-devkit",
    "fixtures": [],
    "runtimePort": 7171,
    "tenant": "acme",
    "studioPath": "/studio"
  }
}
```

`--app`/`--env` override it, then `EACHFORM_APP`/`EACHFORM_ENVIRONMENT`. `apiUrl` never redirects
your token: when it names a different control plane than the one you are logged in to, commands
stop (`EF0162`). `@eachform/server`'s `projectConfig()` reads the same file at run time.
`eachform.dev.json` is still read by `eachform dev`, with a deprecation note.

## A server in another language

`check`, `contracts sync`, `doctor` and `dev` need to know what the app's server registered. For a
TS server they load the module named by `server` in a child Node process and call `describe()`,
`exportContract()` and `exportCatalog()`. A server in any other language (the Console, in Rust)
names a command instead:

```json
{
  "server": {
    "command": ["cargo", "run", "-q", "-p", "management", "--bin", "eachform-describe"],
    "cwd": ".",
    "env": { "EACHFORM_CONSOLE_FEATURES": "true" },
    "timeoutMs": 600000
  }
}
```

Only `command` is required. The CLI runs it from the argument list, never through a shell, in the
app directory (or `cwd`, relative to it), and gives it the app's `.env`, `.env.local`,
`.env.development`, `.env.development.local` and `.eachform/dev.env` (later files win, as with the
TS probe), then the CLI's own environment, then `env`, then `EACHFORM_APP` and
`EACHFORM_ENVIRONMENT` when `contracts sync` (or `dev`) exports for an environment, and `EACHFORM_PROBE_VERSION`
(the answer version it reads, `1`). It kills the command after `timeoutMs` (default 60 s, at most
900 s: a first `cargo run` may compile for minutes) or past 8 MiB of stdout. A command that cannot
start, exits non-zero or times out is `EF0124`; an answer that is not valid is `EF0125`. Both print
the tail of the command's stderr.

### Writing a probe command

The command prints exactly one JSON object on stdout, the probe answer
([`eachform-probe.schema.json`](eachform-probe.schema.json)), and nothing else; logs go to stderr.

```jsonc
{
  "probeVersion": 1,
  "describe": {
    "appId": "console",
    "environment": "development",
    "basePath": "/api/eachform",
    "resolver": "resolveUser", // or resolveContext; "none" fails doctor
    "origins": ["http://localhost:8000"],
    "runtime": true, // a runtime connection is configured (never its URL or key)
    "storage": false,
    "audit": false,
    "installationIndex": false,
    "guardFleet": [],
    "studio": { "enabled": false, "custom": false, "environment": false },
    "registrations": {
      "slots": ["feature.details.sidebar"], // each list sorted
      "resources": [],
      "actions": [],
      "hooks": [],
      "pageSurfaces": [],
      "components": [],
      "blocks": [],
      "menus": [],
      "menuPages": [],
      "navigablePages": [],
      "permissions": ["features.read"],
    },
  },
  "contract": {}, // the contract-bundle your SDK exports
  "catalog": {}, // the capability-catalog derived from it
  "warnings": [], // optional: schema conversion warnings, shown by doctor
}
```

- `describe` is what `eachform.describe()` of `@eachform/server` returns, member for member: names
  and booleans, no secret. Every member is required and unknown members are refused.
- `contract` and `catalog` are protocol documents (`protocol/schemas/contract-bundle.schema.json`,
  `capability-catalog.schema.json`) and pass the same schema, semantic and size checks as on the
  wire. The CLI digests them itself (sha256 of the RFC 8785 canonical form), so `check` compares
  them with the committed exports exactly as it compares a TS module's. Print them in any key
  order or formatting.
- They must belong together: `describe.appId`/`environment` equal the contract's, the catalog has
  the same app and environment, and `catalog.contract` is the contract's digest.
- Follow `EACHFORM_APP` and `EACHFORM_ENVIRONMENT` when they are set, as `projectConfig()` does.
- Describe only: no database, network or runtime calls are needed, and the command should not
  need the app to be running.

In a Rust host the contract and catalog are `crates/server-sdk`'s exports. Try the command with
`eachform check --json` and `eachform doctor --offline`.

`doctor` runs every check of the description and exports for a command (origins, contract and
catalog drift, components, schema warnings, runtime configured, levels 2–4, Studio, the running
app's route) and skips, as not applicable, what only a TS module can answer: the `@eachform/server`
package, the module's `server-only` import and `resolveUser` TODO, client components importing
the module, `resolveUser` tried with test requests, runtime health and the installation index.
`eachform init` plans no TS server module, route or packages for such a project.

### Studio authoring: `eachform authoring serve`

A TS host runs Studio's authoring engine (`@eachform/authoring`) in process. A host in another
language runs it beside itself instead (ADR-0044):

```sh
EACHFORM_AUTHORING_KEYS=relay-1:<64 hex> EACHFORM_AUTHORING_MODEL=anthropic ANTHROPIC_API_KEY=… \
  eachform authoring serve --catalog catalog.json --contract contract.json
```

The engine drafts against the host's contract and catalog: `--catalog` and `--contract` (both or
neither), else the project's `server` as `check` exports it. `--plan` and `--fixtures` add
provider plans and preview fixtures (repeatable). It serves until SIGINT or SIGTERM and prints
`eachform authoring engine listening on http://…`.

| Variable                             | Meaning                                                           |
| ------------------------------------ | ----------------------------------------------------------------- |
| `EACHFORM_AUTHORING_KEYS`            | `id:hexsecret[,…]` (32+ bytes), as `EACHFORM_RUNTIME_KEYS`        |
| `EACHFORM_AUTHORING_LISTEN`          | `host:port`, default `127.0.0.1:8790` (`--listen`)                |
| `EACHFORM_AUTHORING_ALLOW_REMOTE`    | `1`: allow a non-loopback address, plain HTTP (`--allow-remote`)  |
| `EACHFORM_AUTHORING_MAX_TOOL_CALLS`  | Tool calls per turn, 1 to 12 (default 12)                         |
| `EACHFORM_AUTHORING_MAX_TURN_TOKENS` | Model tokens per turn, input and output (default 400,000)         |
| `EACHFORM_AUTHORING_MAX_TURNS`       | Turns running at once (default 32)                                |
| `EACHFORM_AUTHORING_MODEL`           | `scripted` (`EACHFORM_AUTHORING_SCRIPT`), `anthropic` or `openai` |

Every request but `GET /v1/health` must be signed with one of the keys (the runtime's HMAC
scheme: ±30 s, nonces remembered) and every answer is MAC'd. The host SDK's Studio relay is the
only client: it keeps the session, the origin and CSRF checks, `canPublish`, live preview and
every save, and the engine only answers what it would draft (`crates/server-sdk`, "Studio"). A
turn runs at most 180 s. Bad settings are `EF0182`, naming the variable or file, never its value.

## Errors and exit codes

Every error prints `error[EF…]: what happened` and `fix: what to do` (with `--json`, one JSON
object on stderr); `doctor` gives each failing check its code. Codes are listed in `src/codes.ts`
and never change meaning. Exit codes: `0` success, `1` failure, `2` usage error, and for
`check --candidate` a change that needs review. Commands that change something show it and ask on a
terminal; `--yes` skips the question, and without a terminal and without `--yes` nothing changes
(exit 2). `--digest` pins the artifact for CI.

`ship` also says, before it asks, which of the feature's panels, region layouts, menu
arrangements or pages would never show once installed: the runtime withholds them when the
installation lacks a permission their slot or page surface needs, either because the feature does
not request it or because `--grant` does not give it, or when it does not grant the records they
read and write: a collection not given with `--collection`, or an operation on a collection with an
access class not given with `--operations`. These are warnings (it installs anyway), each with its
fix (`--grant features.read`, `--collection notes --operations notes=read,list,create`, or request
the permission in `feature.json`); `--json` puts them in `warnings` (`null` when the control plane
cannot check). `doctor` lists the installed
features of the linked environment in that state (`EF0165`, a warning).

The old lifecycle commands below (`contracts push|activate`, `feature push`, `build start|status`,
`release approve`, `install`, `disable|rollback <tenant> <feature>`, `installations list`,
`studio offer`, `suite push|list`, `evidence show`, `dev up`) still work until the next release and
print their new form on stderr.

The package also installs `eachform` as an alias for existing scripts.

```sh
# in this repo (from source):
node --conditions=@eachform/source packages/cli/src/bin.ts --help
```

## Log in

```sh
# a CLI token from the management UI or `mise run management:seed`; stdin keeps it out of `ps`
printf '%s' "$TOKEN" | eachform login --api-url https://control.example.com --token-stdin
eachform logout
```

`login` checks the token with one cheap authenticated call (`GET /api/v1/builds/<id that cannot
exist>`: `404` means the token is valid, `401` rejected, `403` not a CLI token) and only then
writes the config file. Set `EACHFORM_CONFIG` to choose a path. The CLI uses
`$XDG_CONFIG_HOME/eachform/config.json` or `~/.config/eachform/config.json` by default so it can
reuse existing credentials. The file is written atomically with mode `0600` in a `0700` directory,
and every command refuses it when it is a symlink, belongs to another user or is accessible to
group or others. Tokens are never printed.

Flags (`--api-url`, `--ca-file`) take precedence over environment variables and the config file.
The CLI accepts `EACHFORM_API_URL`, `EACHFORM_TOKEN`, and `EACHFORM_CA_FILE`. Each `EACHFORM_*`
setting takes precedence over its `EACHFORM_*` counterpart. CI can set `EACHFORM_API_URL` and
`EACHFORM_TOKEN` to authenticate without running `login`.

## Commands

| Command                                                                                                           | API                                                                         | Notes                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contracts push <file> --app <app> --env <env>`                                                                   | `POST …/environments/{env}/contracts`                                       | Validates the `contract-bundle` and that its `appId`/`environment` name this app and environment, sends the canonical bytes and checks the digest the server recorded                          |
| `contracts activate <digest> --app --env`                                                                         | `POST …/contracts/{digest}/activate`                                        | Publisher                                                                                                                                                                                      |
| `feature push <dir> --app <app> [--feature <id>]`                                                                 | `POST /apps/{app}/features/{feature}/drafts`                                | Packs the directory (below), prints the revision and source digest; the same source again is `unchanged`                                                                                       |
| `build start --app --feature --revision <n> --env <env> [--wait]`                                                 | `POST …/drafts/{revision}/builds`                                           | Builds against the environment's active contract                                                                                                                                               |
| `build status <build-id> [--wait]`                                                                                | `GET /builds/{id}`                                                          | Prints state, stages, diagnostics, failed tests and the artifact digest. Exit 1 for `failed`, `cancelled`, `expired` (or not done when `--wait` timed out)                                     |
| `release approve <build-id> --digest <sha256:…> [--trust-root <file>]`                                            | `GET /builds/{id}`, then `POST /builds/{id}/approve`                        | The digest is required and must equal the build's artifact digest (checked before approving, and again on the returned envelope); prints the signed envelope's digest                          |
| `install <tenant> <feature> --app --env --artifact <sha256:…> [--grant <permission>]... [--collection <name>]...` | `PUT …/installations/{tenant}/{feature}`, then `POST …/installation-checks` | Grants and collections are sorted and de-duplicated; the summary then names any UI the installation never shows                                                                                |
| `disable <tenant> <feature> --app --env --reason <text>`                                                          | `POST …/installations/{tenant}/{feature}/disable`                           |                                                                                                                                                                                                |
| `rollback <tenant> <feature> --app --env --reason <text>`                                                         | `POST …/installations/{tenant}/{feature}/rollback`                          | A new generation pointing at the previous approved artifact                                                                                                                                    |
| `installations list --app --env`                                                                                  | `GET …/environments/{env}/installations`                                    | Desired against observed state. **Needs a management route that does not exist yet** (requested from P3-M; today the request reaches the web fallback, whose `404 Not Found` the CLI explains) |

Every command takes `--json` (print the API's JSON instead of a summary) and `--timeout <s>` (per
request, default 30; with `--wait`, the whole wait, default 900). Exit codes: `0` success, `1`
failure, `2` usage error.

## Feature source

`feature push` packs a directory exactly like the build worker's `SourceBundle::from_dir`
([docs/phase3/build-worker.md](../../docs/phase3/build-worker.md), "Source layout rules"): it
takes `feature.json`, `storage.json`, `ui/*.json`, `hooks/**/*.ts`, `tests/acceptance.json` and
`*.md`, and skips (and lists on stderr) hidden entries, `node_modules/`, `dist/`, `*.test.ts` and
everything else. The directory is untrusted: symlinks are never followed (a symlink or a special
file on the layout is an error; off the layout it is skipped unread), files are opened with
`O_NOFOLLOW` and sizes are checked before reading. The bundle is then validated with the
protocol's `source-bundle` checks (1–64 files, 256 KiB each, 1 MiB in total, UTF-8, path syntax,
case clashes, `feature.json`), so a push the server would refuse fails locally.

## Transport

- `https:` is TLS 1.3 only with X25519MLKEM768 key exchange (`secureTlsOptions` from
  `@eachform/server/tls`, ADR-0010); pass a private CA with `--ca-file`.
- Plain `http:` only for a loopback host, unless `--allow-plain-http` (the token would travel in
  clear text).
- Redirects are never followed, responses are read up to 8 MiB, and every request carries a fresh
  `x-trace-id` that the control plane records in its audit log; errors print it.
- Status codes map to actionable messages: `401` log in again, `403` scope or role, `404` not
  found or not in your organization, `409` conflict, `413` too large, `422` invalid input, `503`
  the control plane cannot do it now (approvals need its signing keys). Server text and build
  diagnostics are printed with control characters replaced.
