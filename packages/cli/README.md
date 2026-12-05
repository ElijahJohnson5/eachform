# @eachform/cli

`eachform` is the command-line client for the control plane's management API (`/api/v1`,
[docs/phase3/management.md](../../docs/phase3/management.md)). It registers contracts, pushes
feature source as draft revisions, starts and follows builds, approves releases by digest and
changes installations. Node ≥ 26. It depends on the workspace's `@eachform/protocol`,
`@eachform/server` (TLS settings) and `@eachform/authoring` (the plan checker and lowering behind
`eachform plan check|build`). Hosts import Studio authoring from `@eachform/authoring`, not from
the CLI.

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
