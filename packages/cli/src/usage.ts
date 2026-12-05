/** The CLI's version banner and help text. */

import { PROTOCOL_VERSION } from '@eachform/protocol';

export const CLI_VERSION = '0.0.0';

/** Returns the CLI version banner. */
export function versionBanner(version: string = CLI_VERSION): string {
  return `eachform ${version} (protocol ${PROTOCOL_VERSION})`;
}

export const USAGE: string = `${versionBanner()}

Usage: eachform <command> [options]

  login --api-url <url> [--token <token> | --token-stdin]
                                  Check a CLI token and store it (config file, mode 0600)
  logout                          Delete the stored token
  contracts push <file> --app <app> --env <env> [--catalog <file>]
                                  Register a contract bundle (immutable; same digest is a no-op)
                                  and, with --catalog, the capability catalog derived from it
  contracts activate <digest> --app <app> --env <env>
                                  Make a registered contract the environment's active one
  feature push <dir> --app <app> [--feature <id>]
                                  Push a feature's source as a draft revision (idempotent)
  build start --app <app> --feature <id> --revision <n> --env <env> [--wait]
                                  Build a draft against the environment's active contract
  build status <build-id> [--wait]
                                  Show a build: stages, diagnostics, tests, artifact digest
  release approve <build-id> --digest <sha256:…> [--trust-root <file>] [--evidence <sha256:…>]...
                                  Approve (sign) exactly that artifact digest; an artifact with
                                  guards needs passing evidence of the provider's suites
  install <tenant> <feature> --app <app> --env <env> --artifact <sha256:…>
          [--grant <permission>]... [--collection <name>]...
          [--operations <collection>=<op>[,<op>]...]...
                                  Install an approved artifact for a tenant; --operations grants
                                  page record operations (read, list, create, update,
                                  transition) on a
                                  granted collection (none without it)
  disable <tenant> <feature> --app <app> --env <env> --reason <text>
  rollback <tenant> <feature> --app <app> --env <env> --reason <text>
  installations list --app <app> --env <env>
                                  Desired vs observed state of every installation

Studio publishing (ADR-0020):
  studio offer <build-id> --app <app> --env <env> --digest <sha256:…> --fixtures <file>
          [--catalog-digest <sha256:…>]
                                  Offer a built revision of a provider feature to the
                                  environment's Studio tenants, with pinned preview data
  publication list | approve | refuse
                                  Deprecated: use eachform reviews (same flags still accepted)

Publish policy and reviews (ADR-0027):
  policy show --app <app> --env <env>
                                  The environment's current publish policy: rules, default,
                                  limits and the floors no policy can loosen
  policy set <policy.json> --app <app> --env <env>
                                  Store a publish-policy document as the next revision
  policy preset <review-everything|recommended|open> --app <app> --env <env>
                                  Store a built-in preset as the next revision
  policy simulate <policy.json> --app <app> --env <env>
                                  What a draft policy would have decided for the last 50
                                  requests (nothing is stored)
  reviews [list] --app <app> --env <env>
                                  Tenant requests the policy sent to review, oldest first
  reviews approve <request-id> --app <app> --env <env> [--yes]
          [--digest <sha256:…>] [--binding <sha256:…>] [--evidence <sha256:…>]...
                                  Show what the request binds, confirm, then approve exactly
                                  that: signs the artifact if needed and installs it for the tenant
  reviews refuse <request-id> --app <app> --env <env> --reason <text> [--yes]

Guard evidence and rollouts (ADR-0026):
  suite push <suite.json> --app <app> --feature <id>
                                  Record the provider's behavioural suite for a guarded hook
                                  (guard cases; builds run it on their artifact)
  suite list --app <app> --feature <id>
                                  The current suite of each hook
  evidence show <build-id>        What the suites gave on the build's artifact, and whether
                                  it can be approved
  guard-rollout report --app <app> --env <env> --tenant <id> --hook <hook>
          --state staging|open|blocked|suspended --generation <n>
          [--guard <feature>=<sha256:…>]... [--message <text>]
                                  Report the app's guard rollout, so Studio shows a guarded
                                  revision as active only once the app enforces it

Local development (run in the app directory, next to eachform.dev.json; needs Docker):
  dev trust [--kit <dir>]         Check a dev kit and record its pins in eachform.dev.json
  dev up [--kit <dir>]            Check the kit against the pins, start the runtime on
                                  127.0.0.1 and write the host settings to .eachform/dev.env
  dev status                      Show the dev runtime's container and health
  dev down [--purge]              Stop and remove the dev runtime (--purge: delete .eachform/)
  dev pin <eachform.local.json>   Pin a runtime config to its contract and feature manifests

Feature plans (local, no API):
  plan check <plan.json> --catalog <file> --contract <file> [--json]
                                  Check a feature plan against a capability catalog and contract
  plan build <plan.json> --catalog <file> --contract <file> --out <dir> [--acceptance <file>] [--json]
                                  Check the plan, then write its feature bundle into <dir>
                                  (a plan with guards, with or without pages: a source bundle
                                  for feature push, with the acceptance cases as
                                  tests/acceptance.json; they never count as provider evidence)

Options for every command that calls the API:
  --api-url <url>        Management URL (default: $EACHFORM_API_URL, then the config file)
  --ca-file <file>       PEM CA to trust for https (default: $EACHFORM_CA_FILE)
  --allow-plain-http     Allow http:// to a host that is not loopback (the token is sent in clear)
  --timeout <seconds>    Per request (default 30); with --wait, the total wait (default 900)
  --json                 Print the API's JSON instead of a summary

The token comes from $EACHFORM_TOKEN, else the config file ($EACHFORM_CONFIG, else
$XDG_CONFIG_HOME/eachform/config.json, else ~/.config/eachform/config.json). https is TLS 1.3
with X25519MLKEM768 key exchange only.`;
