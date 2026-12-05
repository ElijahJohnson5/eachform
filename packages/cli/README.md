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

## Errors and exit codes

Every error prints `error[EF…]: what happened` and `fix: what to do` (with `--json`, one JSON
object on stderr); `doctor` gives each failing check its code. Codes are listed in `src/codes.ts`
and never change meaning. Exit codes: `0` success, `1` failure, `2` usage error, and for
`check --candidate` a change that needs review. Commands that change something show it and ask on a
terminal; `--yes` skips the question, and without a terminal and without `--yes` nothing changes
(exit 2). `--digest` pins the artifact for CI.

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

| Command                                                                                                           | API                                                  | Notes                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contracts push <file> --app <app> --env <env>`                                                                   | `POST …/environments/{env}/contracts`                | Validates the `contract-bundle` and that its `appId`/`environment` name this app and environment, sends the canonical bytes and checks the digest the server recorded                          |
| `contracts activate <digest> --app --env`                                                                         | `POST …/contracts/{digest}/activate`                 | Publisher                                                                                                                                                                                      |
| `feature push <dir> --app <app> [--feature <id>]`                                                                 | `POST /apps/{app}/features/{feature}/drafts`         | Packs the directory (below), prints the revision and source digest; the same source again is `unchanged`                                                                                       |
| `build start --app --feature --revision <n> --env <env> [--wait]`                                                 | `POST …/drafts/{revision}/builds`                    | Builds against the environment's active contract                                                                                                                                               |
| `build status <build-id> [--wait]`                                                                                | `GET /builds/{id}`                                   | Prints state, stages, diagnostics, failed tests and the artifact digest. Exit 1 for `failed`, `cancelled`, `expired` (or not done when `--wait` timed out)                                     |
| `release approve <build-id> --digest <sha256:…> [--trust-root <file>]`                                            | `GET /builds/{id}`, then `POST /builds/{id}/approve` | The digest is required and must equal the build's artifact digest (checked before approving, and again on the returned envelope); prints the signed envelope's digest                          |
| `install <tenant> <feature> --app --env --artifact <sha256:…> [--grant <permission>]... [--collection <name>]...` | `PUT …/installations/{tenant}/{feature}`             | Grants and collections are sorted and de-duplicated                                                                                                                                            |
| `disable <tenant> <feature> --app --env --reason <text>`                                                          | `POST …/installations/{tenant}/{feature}/disable`    |                                                                                                                                                                                                |
| `rollback <tenant> <feature> --app --env --reason <text>`                                                         | `POST …/installations/{tenant}/{feature}/rollback`   | A new generation pointing at the previous approved artifact                                                                                                                                    |
| `installations list --app --env`                                                                                  | `GET …/environments/{env}/installations`             | Desired against observed state. **Needs a management route that does not exist yet** (requested from P3-M; today the request reaches the web fallback, whose `404 Not Found` the CLI explains) |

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
