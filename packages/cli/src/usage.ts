/** The CLI's version banner and help text (`eachform --help`, `eachform help all`). */

import { PROTOCOL_VERSION } from '@eachform/protocol';

export const CLI_VERSION = '0.0.0';

/** Returns the CLI version banner. */
export function versionBanner(version: string = CLI_VERSION): string {
  return `eachform ${version} (protocol ${PROTOCOL_VERSION})`;
}

const INTEGRATING = `Usage: eachform <command> [options]

Add Eachform to your app (run these in the app's directory):
  init [--apply]          Show the files Eachform adds (one route, one server module,
                          eachform.json); --apply writes them, asking before replacing any
  link [--create]         Pick the app and environment from the control plane's list (logs in
                          if needed); owners may create them (--create without a terminal)
  dev                     Export the contract, sync it to your dev environment, start the
                          local runtime and print the Studio URL (--local: the whole stack,
                          control plane included, on this machine from the kit's images)
  doctor [--json]         Check the integration end to end; each problem has an EF code and a fix
  check [--candidate]     CI: are the committed contract and catalog exports up to date?
                          (--candidate: exit 0 compatible, 1 incompatible, 2 needs review;
                          --write: update them)
  contracts sync          Export from your server (module or command), register and activate it
  authoring serve         Run the Studio authoring engine beside a host that is not TypeScript
                          (loopback, signed requests; EACHFORM_AUTHORING_KEYS and the model env)

App and environment come from eachform.json (or --app/--env, $EACHFORM_APP/$EACHFORM_ENVIRONMENT).
Every command takes --json. Run "eachform help all" for the operating commands.`;

const OPERATING = `Operating (asks before changing anything; --yes skips, --digest pins for CI):
  ship [<dir>] [--to <tenant>]... [--grant <permission>]... [--collection <name>]...
          [--operations <collection>=<op>[,<op>]...]... [--evidence <sha256:…>]... [--digest <sha256:…>]
                          Push a feature's source, build it, show what was built, then approve
                          it and install it for the --to tenants
  features                What is installed in the environment, by feature and tenant
  status <feature|build-id> [--wait]
                          A feature's installations, or a build's stages, tests and artifact
  rollback <feature> [--tenant <id>] [--reason <text>]
                          Return a tenant's installation to its previous artifact
  disable <feature> [--tenant <id>] [--reason <text>]
                          Turn a feature off for a tenant (also one of their own)
  enable <feature> [--tenant <id>] [--reason <text>]
                          Turn it on again, unless the tenant turned it off in Studio
  templates offer <feature|build-id> [--fixtures <file>] [--catalog-digest <sha256:…>]
                          Offer the feature's last shipped build to the environment's Studio
                          tenants, with its preview data (eachform/previews/<feature>.preview.json)
  reviews [list] | approve <request-id> | refuse <request-id> --reason <text>
                          Tenant requests the publish policy sent to review (ADR-0027)
  policy show | set <policy.json> | preset <name> | simulate <policy.json>
                          The environment's publish policy
  suites push <suite.json> --feature <id> | suites list --feature <id>
                          The provider's behavioural suites for guarded hooks (ADR-0026)
  evidence <build-id>     What the suites gave on a build's artifact
  guard-rollout report --tenant <id> --hook <hook> --state staging|open|blocked|suspended
          --generation <n> [--guard <feature>=<sha256:…>]... [--message <text>]
                          Report the app's guard rollout by hand
  plan check <plan.json> [--json]
  plan build <plan.json> --out <dir> [--acceptance <file>] [--json]
                          Check a feature plan, or write its bundle (local; catalog and contract
                          default to the exports in eachform.json)

Local runtime:
  dev trust [--kit <dir>] Check a dev kit and record its pins in eachform.json
  dev status | dev down [--local] [--purge] | dev pin <eachform.local.json>

Session:
  login --api-url <url> [--token-stdin]   Check a CLI token and store it (mode 0600)
  logout                                  Delete the stored token

Options for every command that calls the API:
  --app <app> --env <env> Override eachform.json
  --api-url <url>         Management URL (default: $EACHFORM_API_URL, then the stored login)
  --ca-file <file>        PEM CA to trust for https (default: $EACHFORM_CA_FILE)
  --allow-plain-http      Allow http:// to a host that is not loopback (the token is sent in clear)
  --timeout <seconds>     Per request (default 30); with --wait, the total wait (default 900)
  --json                  Print JSON instead of a summary

Deprecated, still working until the next release (each prints its new form):
  contracts push|activate → contracts sync     feature push, build start, release approve,
  install → ship                               build status → status
  installations list → features                studio offer → templates offer
  suite push|list → suites push|list           evidence show → evidence
  dev up → dev                                 disable|rollback <tenant> <feature> →
                                               disable|rollback <feature> --tenant <tenant>

Errors print "error[EF…]: what happened" and "fix: what to do". Exit codes: 0 ok, 1 failed,
2 usage (or check --candidate: needs review). The token comes from $EACHFORM_TOKEN, else the
stored login ($EACHFORM_CONFIG, else $XDG_CONFIG_HOME/eachform/config.json, else
~/.config/eachform/config.json). https is TLS 1.3 with X25519MLKEM768 key exchange only.`;

/** The first screen: what an integrator needs. */
export const USAGE: string = `${versionBanner()}

${INTEGRATING}`;

/** Everything: integrating, operating, the old forms. */
export const USAGE_ALL: string = `${USAGE}

${OPERATING}`;
