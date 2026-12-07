/**
 * Stable `EF` codes: every error the CLI prints and every `eachform doctor` check carries one, with
 * one line that says what to do. Codes never change meaning; new ones are added, retired ones
 * stay reserved. Ranges:
 *
 * - `EF00xx` command line and unexpected failures
 * - `EF01xx` `doctor` checks of the host integration
 * - `EF02xx` the project file (`eachform.json`)
 * - `EF03xx` the management API (HTTP status, transport)
 * - `EF04xx` local development (`eachform dev`)
 * - `EF05xx` contracts and compatibility (`check`, `contracts sync`)
 * - `EF06xx` operating features (`ship`, `rollback`, `disable`, `templates offer`)
 */

export interface CodeInfo {
  /** What went wrong, in a few words. */
  readonly title: string;
  /** The one line that says what to do. */
  readonly fix: string;
}

export type Code =
  | 'EF0001'
  | 'EF0002'
  | 'EF0003'
  | 'EF0004'
  | 'EF0101'
  | 'EF0102'
  | 'EF0103'
  | 'EF0104'
  | 'EF0110'
  | 'EF0111'
  | 'EF0120'
  | 'EF0121'
  | 'EF0122'
  | 'EF0123'
  | 'EF0124'
  | 'EF0125'
  | 'EF0130'
  | 'EF0131'
  | 'EF0140'
  | 'EF0150'
  | 'EF0151'
  | 'EF0152'
  | 'EF0153'
  | 'EF0154'
  | 'EF0155'
  | 'EF0156'
  | 'EF0157'
  | 'EF0158'
  | 'EF0159'
  | 'EF0160'
  | 'EF0161'
  | 'EF0162'
  | 'EF0163'
  | 'EF0164'
  | 'EF0165'
  | 'EF0170'
  | 'EF0171'
  | 'EF0172'
  | 'EF0180'
  | 'EF0181'
  | 'EF0182'
  | 'EF0190'
  | 'EF0191'
  | 'EF0201'
  | 'EF0202'
  | 'EF0203'
  | 'EF0300'
  | 'EF0301'
  | 'EF0302'
  | 'EF0303'
  | 'EF0304'
  | 'EF0305'
  | 'EF0306'
  | 'EF0307'
  | 'EF0310'
  | 'EF0401'
  | 'EF0402'
  | 'EF0403'
  | 'EF0404'
  | 'EF0405'
  | 'EF0406'
  | 'EF0501'
  | 'EF0502'
  | 'EF0503'
  | 'EF0601'
  | 'EF0602'
  | 'EF0603'
  | 'EF0604'
  | 'EF0605'
  | 'EF0606';

export const CODES: Readonly<Record<Code, CodeInfo>> = {
  EF0001: {
    title: 'command failed',
    fix: 'Read the message above; `eachform doctor` checks the whole setup.',
  },
  EF0002: { title: 'invalid command line', fix: 'Run `eachform --help` for commands and flags.' },
  EF0003: {
    title: 'confirmation needed',
    fix: 'Run it in a terminal to confirm, or pass --yes (CI: also pin the target with --digest).',
  },
  EF0004: { title: 'cancelled', fix: 'Nothing was changed. Run the command again to retry.' },

  EF0101: {
    title: 'resolveUser not implemented',
    fix: 'Fill in resolveUser in your server module (return the signed-in user’s tenantId, id and role, or null) and delete its TODO(eachform) line.',
  },
  EF0102: {
    title: 'resolveUser accepts anonymous requests',
    fix: 'resolveUser must return null when the request has no valid session; read the user from your own verified session, never from request input.',
  },
  EF0103: {
    title: 'resolveUser gave no user for the signed-in request',
    fix: 'Check the --header you passed (a real session cookie or token) and that resolveUser reads it.',
  },
  EF0104: {
    title: 'resolveUser failed',
    fix: 'Make resolveUser return { tenantId, id, role } or null without throwing; see the error above.',
  },
  EF0110: {
    title: 'Eachform packages missing',
    fix: 'Install them with the command shown (packages: @eachform/server, @eachform/react).',
  },
  EF0111: {
    title: 'Eachform package versions differ',
    fix: 'Install the same version of every @eachform/* package (and react within the peer range).',
  },
  EF0120: {
    title: 'server module not found',
    fix: 'Run `eachform init --apply`, or set "server" in eachform.json to the file that calls createEachformServer.',
  },
  EF0121: {
    title: 'server module did not load',
    fix: 'Make it importable by Node (`node --conditions=react-server <file>`): fix the error above; set "conditions" in eachform.json if your packages need one.',
  },
  EF0122: {
    title: 'server code imported from a client component',
    fix: 'Import the server module (and @eachform/server) only from server code: route handlers, server components, server actions.',
  },
  EF0123: {
    title: "server module lacks import 'server-only'",
    fix: "Add `import 'server-only';` as its first line so a bundler refuses it in client code.",
  },
  EF0124: {
    title: 'server probe command failed',
    fix: 'Run the "server.command" of eachform.json yourself in the app directory and fix the error above; raise "server.timeoutMs" if it only needs longer.',
  },
  EF0125: {
    title: 'server probe command answered badly',
    fix: 'Make the command print only the probe answer on stdout, one JSON object as packages/cli/eachform-probe.schema.json describes; logs go to stderr.',
  },
  EF0130: {
    title: 'Eachform route not mounted',
    fix: 'Add app/api/eachform/[...eachform]/route.ts exporting eachform.handler as GET and POST (`eachform init --apply` writes it).',
  },
  EF0131: {
    title: 'Eachform route not reachable',
    fix: 'Start the app (and pass --url if it is not at the origin in eachform.json); the route must answer POST <basePath>/slots.',
  },
  EF0140: {
    title: 'app origin not configured',
    fix: 'Set "origin" in eachform.json (development) and APP_ORIGIN in every deployment, exactly as browsers send Origin.',
  },
  EF0150: {
    title: 'contract export out of date',
    fix: 'Run `eachform check --write` (local) or `eachform contracts sync` (also registers it), then commit the exported files.',
  },
  EF0151: {
    title: 'catalog export out of date',
    fix: 'Run `eachform check --write` (local) or `eachform contracts sync`, then commit the exported catalog.',
  },
  EF0152: {
    title: 'component without a renderer',
    fix: 'Map it in your <EachformProvider components={...}>; the default renderers cover only the built-in names.',
  },
  EF0153: {
    title: 'schema conversion warnings',
    fix: 'Simplify the named schemas (refinements and transforms do not survive the export), or pass strictSchemas to fail on them.',
  },
  EF0154: {
    title: 'summaries without your components',
    fix: 'Add a Summary to the components map (props: SummaryProps from @eachform/react; DefaultSummary is a starting point), or load @eachform/react/styles so the default matches.',
  },
  EF0155: {
    title: 'field kinds use default controls',
    fix: 'Map DateInput, DateTimeInput, MoneyInput, TextArea and ReferenceSelect next to Input in your components, so date, amount, long text and reference fields match your forms.',
  },
  EF0156: {
    title: 'conditional fields use the default reveal',
    fix: 'Map Reveal next to Input in your components (props: RevealProps from @eachform/react; DefaultReveal is a starting point), or load @eachform/react/styles: without either, fields that depend on an answer appear and disappear without motion.',
  },
  EF0157: {
    title: 'boards without your components',
    fix: 'Add a Board to the components map (props: BoardProps from @eachform/react; DefaultBoard is a starting point, keep its Move to… menu and keyboard moves), or load @eachform/react/styles so the default matches.',
  },
  EF0158: {
    title: 'removed experimental regions entry',
    fix: 'Replace the regions-experimental imports: register regions and blocks with eachform.region() and eachform.block(), resolve with eachform.resolveRegion(), and render EachformRegion from @eachform/react (ADR-0031).',
  },
  EF0159: {
    title: 'menu not wired to its profile',
    fix: "Render the menu from eachform.resolveNavigation() in your layout (it falls back to your usual menu), and list the page surface whose feature pages appear in it under the menu's pages option (ADR-0041).",
  },
  EF0160: {
    title: 'not logged in',
    fix: 'Run `eachform login --api-url <url> --token-stdin` (or `eachform link`), or set EACHFORM_TOKEN.',
  },
  EF0161: {
    title: 'not linked',
    fix: 'Run `eachform link` to pick the app and environment.',
  },
  EF0162: {
    title: 'logged in to another control plane',
    fix: 'Log in to the control plane eachform.json names (`eachform login --api-url <apiUrl>`), or run `eachform link` again.',
  },
  EF0163: {
    title: 'linked app or environment not found',
    fix: 'Check the names in eachform.json, or run `eachform link` and pick them again.',
  },
  EF0164: {
    title: 'dev tenant not mapped',
    fix: 'Run `eachform dev` (it maps "dev.tenant" in a test environment), or map the tenant in the Console, Tenants.',
  },
  EF0165: {
    title: 'installed UI that never shows',
    fix: 'Grant what the warning names (`eachform ship <dir> --to <tenant> --grant <permission>`, `--collection <name> --operations <name>=<ops>`), or request the permission in the feature and ship again.',
  },
  EF0170: {
    title: 'runtime not configured',
    fix: 'Run `eachform dev` (it starts a local runtime and writes .eachform/dev.env), or set EACHFORM_RUNTIME_URL, _KEY_ID and _SECRET.',
  },
  EF0171: {
    title: 'runtime unreachable or unhealthy',
    fix: 'Start it with `eachform dev` (or check the runtime your settings name); `eachform dev status` shows it.',
  },
  EF0172: {
    title: 'installation index not verified',
    fix: 'Check EACHFORM_TRUST_ROOT and EACHFORM_ENVIRONMENT_ID against the control plane, and that the runtime syncs.',
  },
  EF0180: {
    title: 'Studio not configured',
    fix: 'Issue a Studio broker in the Console and set EACHFORM_STUDIO_URL and EACHFORM_STUDIO_BROKER_TOKEN on the server.',
  },
  EF0181: {
    title: 'Studio relay did not answer',
    fix: 'Check the broker token and that the tenant is mapped and opted in to Studio in the Console.',
  },
  EF0182: {
    title: 'authoring engine process not configured',
    fix: 'Set EACHFORM_AUTHORING_KEYS and EACHFORM_AUTHORING_MODEL (see `eachform authoring serve` in the CLI README), and pass --catalog/--contract or run it in the app directory.',
  },
  EF0190: {
    title: 'feature storage not configured',
    fix: 'Pass storage to createEachformServer (e.g. postgresStore from @eachform/server/storage/postgres): pages and forms keep records there.',
  },
  EF0191: {
    title: 'action audit not configured',
    fix: 'Pass onAudit to createEachformServer: without it every action call fails closed.',
  },

  EF0201: {
    title: 'no eachform.json',
    fix: 'Run `eachform init` in the app directory (or `eachform link` to create it).',
  },
  EF0202: {
    title: 'invalid eachform.json',
    fix: 'Fix the setting named above (schema: node_modules/@eachform/cli/eachform.schema.json).',
  },
  EF0203: {
    title: 'deprecated project file',
    fix: 'Move these settings into eachform.json (see the note); the old files are read for one more release.',
  },

  EF0300: {
    title: 'unexpected management API answer',
    fix: 'Retry; if it persists, send the trace id to your Eachform operator.',
  },
  EF0301: {
    title: 'token rejected',
    fix: 'Log in again with a fresh token: `eachform login --api-url <url> --token-stdin`.',
  },
  EF0302: {
    title: 'not allowed',
    fix: 'Use a CLI token whose role may do this (engineers push; publishers activate, approve and install).',
  },
  EF0303: {
    title: 'not found',
    fix: 'Check the app, environment, feature, tenant or id (and that it is in your organization).',
  },
  EF0304: {
    title: 'conflict',
    fix: 'The target changed or is not ready; read the reason above, then retry.',
  },
  EF0305: { title: 'too large', fix: 'Make the upload smaller (the limit is in the message).' },
  EF0306: { title: 'refused input', fix: 'Fix the input the message names, then retry.' },
  EF0307: {
    title: 'control plane unavailable',
    fix: 'Try again later, or ask the operator (signing keys may be offline).',
  },
  EF0310: {
    title: 'cannot reach the control plane',
    fix: 'Check the API URL, your network and the CA (--ca-file); then retry.',
  },

  EF0401: {
    title: 'no dev kit',
    fix: 'Put the dev kit from your Eachform provider in ./eachform-devkit (or set "dev.kit" in eachform.json, or EACHFORM_DEVKIT).',
  },
  EF0402: {
    title: 'dev kit not trusted',
    fix: 'Run `eachform dev trust`, review what it pins, and commit eachform.json.',
  },
  // Retired with E7-c (`eachform dev --local` exists now); kept reserved.
  EF0403: {
    title: 'local control plane not available yet',
    fix: 'Use `eachform dev` (runtime only, linked to a hosted dev environment); --local needs the pinned control-plane images (E7-c).',
  },
  EF0404: {
    title: 'dev kit stale or changed',
    fix: 'Rebuild the kit from the Eachform checkout your SDK came from (`mise run devkit:pack`), run `eachform dev trust --kit <dir>`, install the SDK from that kit (`npm install <kit>/sdk/*.tgz`) and commit eachform.json.',
  },
  EF0405: {
    title: 'dev kit has no local stack',
    fix: 'Use a kit built with the local stack images (`mise run devkit:pack` builds them), then run `eachform dev trust`.',
  },
  EF0406: {
    title: 'local stack failed',
    fix: 'Read the log lines above (`docker compose -p <project> logs <service>` shows more), fix the cause and run `eachform dev --local` again; `eachform dev down --local --purge` starts from scratch.',
  },

  EF0501: {
    title: 'contract or catalog drifted',
    fix: 'Run `eachform check --write` (or `eachform contracts sync`) and commit the exported files.',
  },
  EF0502: {
    title: 'incompatible contract change',
    fix: 'Keep removed or changed primitives (add new versions next to them) until no installed feature uses them.',
  },
  EF0503: {
    title: 'contract change needs review',
    fix: 'A changed version needs the compatibility check of the control plane (Phase 4); review the change by hand meanwhile.',
  },

  EF0601: {
    title: 'build failed',
    fix: 'Fix the diagnostics above, then run `eachform ship` again.',
  },
  EF0602: {
    title: 'digest mismatch',
    fix: 'The target changed since you pinned --digest; review it again (without --digest) or pin the new digest.',
  },
  EF0603: {
    title: 'nothing to roll back to',
    fix: 'This installation has no earlier approved artifact; use `eachform disable` to turn it off.',
  },
  EF0604: {
    title: 'not installed',
    fix: 'Check the feature and tenant: `eachform features` lists what is installed.',
  },
  EF0605: {
    title: 'no build to use',
    fix: 'Ship the feature first (`eachform ship <dir>`) or pass a build id; `eachform status <feature>` shows its latest build.',
  },
  EF0606: {
    title: 'installation moved',
    fix: 'Someone changed the installation after it was shown; run the command again to review the current state.',
  },
};

/** The fix line of a code. */
export function fixFor(code: Code): string {
  return CODES[code].fix;
}

/** The code of a management API status. */
export function codeForStatus(status: number): Code {
  switch (status) {
    case 401:
      return 'EF0301';
    case 403:
      return 'EF0302';
    case 404:
    case 405:
      return 'EF0303';
    case 409:
      return 'EF0304';
    case 413:
      return 'EF0305';
    case 400:
    case 422:
      return 'EF0306';
    case 502:
    case 503:
    case 504:
      return 'EF0307';
    default:
      return 'EF0300';
  }
}
