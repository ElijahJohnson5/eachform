/**
 * `eachform`: command-line client for the control plane's management API, and the local dev
 * runtime (`eachform dev`, see `dev.ts`).
 *
 * Settings come from flags, then `EACHFORM_API_URL` / `EACHFORM_TOKEN` / `EACHFORM_CA_FILE`, then
 * the config file that `eachform login` writes (see `config.ts`). Tokens are never printed.
 * Exit codes: 0 success, 1 failure (API error, failed build, invalid input), 2 usage error.
 */

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { ParseArgsConfig } from 'node:util';

import { PROTOCOL_VERSION } from '@eachform/protocol';

import {
  buildStart,
  buildStatus,
  changeInstallation,
  check,
  contractsActivate,
  contractsPush,
  featurePush,
  install,
  installationsList,
  releaseApprove,
} from './commands.ts';
import type { CommandContext, CommandIo, WaitOptions } from './commands.ts';
import { checkToken, configPath, readConfig, removeConfig, writeConfig } from './config.ts';
import type { ConfigEnvironment } from './config.ts';
import { devDown, devPin, devStatus, devTrust, devUp, nodeDevIo } from './dev.ts';
import type { DevIo } from './dev.ts';
import { ApiError, CliError, UsageError, printable } from './errors.ts';
import { DEFAULT_TIMEOUT_MS, ManagementClient, parseApiUrl } from './http.ts';
import { planBuild, planCheck } from './plan/commands.ts';

export const CLI_VERSION = '0.0.0';

/** Returns the CLI version banner. */
export function versionBanner(version: string = CLI_VERSION): string {
  return `eachform ${version} (protocol ${PROTOCOL_VERSION})`;
}

/** Everything the CLI touches outside itself; `nodeIo()` in `bin.ts`, fakes in tests. */
export interface CliIo extends CommandIo, ConfigEnvironment {
  /** Reads all of standard input (for `--token-stdin`). */
  readonly readStdin: () => Promise<string>;
  /** For `eachform dev`: working directory, Docker, ports (default: this process; tests fake it). */
  readonly dev?: DevIo;
}

export const USAGE: string = `${versionBanner()}

Usage: eachform <command> [options]

  login --api-url <url> [--token <token> | --token-stdin]
                                  Check a CLI token and store it (config file, mode 0600)
  logout                          Delete the stored token
  contracts push <file> --app <app> --env <env>
                                  Register a contract bundle (immutable; same digest is a no-op)
  contracts activate <digest> --app <app> --env <env>
                                  Make a registered contract the environment's active one
  feature push <dir> --app <app> [--feature <id>]
                                  Push a feature's source as a draft revision (idempotent)
  build start --app <app> --feature <id> --revision <n> --env <env> [--wait]
                                  Build a draft against the environment's active contract
  build status <build-id> [--wait]
                                  Show a build: stages, diagnostics, tests, artifact digest
  release approve <build-id> --digest <sha256:…> [--trust-root <file>]
                                  Approve (sign) exactly that artifact digest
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
  plan build <plan.json> --catalog <file> --contract <file> --out <dir> [--json]
                                  Check the plan, then write its feature bundle into <dir>

Options for every command that calls the API:
  --api-url <url>        Management URL (default: $EACHFORM_API_URL, then the config file)
  --ca-file <file>       PEM CA to trust for https (default: $EACHFORM_CA_FILE)
  --allow-plain-http     Allow http:// to a host that is not loopback (the token is sent in clear)
  --timeout <seconds>    Per request (default 30); with --wait, the total wait (default 900)
  --json                 Print the API's JSON instead of a summary

The token comes from $EACHFORM_TOKEN, else the config file ($EACHFORM_CONFIG, else
$XDG_CONFIG_HOME/eachform/config.json, else ~/.config/eachform/config.json). https is TLS 1.3
with X25519MLKEM768 key exchange only.`;

type Options = NonNullable<ParseArgsConfig['options']>;

const API_OPTIONS = {
  'api-url': { type: 'string' },
  'ca-file': { type: 'string' },
  'allow-plain-http': { type: 'boolean' },
  timeout: { type: 'string' },
  json: { type: 'boolean' },
} as const satisfies Options;

const APP_ENV = {
  app: { type: 'string' },
  env: { type: 'string' },
} as const satisfies Options;

interface CommandSpec {
  readonly positionals: readonly string[];
  readonly options: Options;
  /** Whether it calls the API (and so needs settings). */
  readonly api: boolean;
}

const COMMANDS = {
  login: {
    positionals: [],
    options: {
      'api-url': { type: 'string' },
      'ca-file': { type: 'string' },
      'allow-plain-http': { type: 'boolean' },
      timeout: { type: 'string' },
      token: { type: 'string' },
      'token-stdin': { type: 'boolean' },
    },
    api: false,
  },
  logout: { positionals: [], options: {}, api: false },
  'contracts push': { positionals: ['file'], options: { ...API_OPTIONS, ...APP_ENV }, api: true },
  'contracts activate': {
    positionals: ['digest'],
    options: { ...API_OPTIONS, ...APP_ENV },
    api: true,
  },
  'feature push': {
    positionals: ['dir'],
    options: { ...API_OPTIONS, app: { type: 'string' }, feature: { type: 'string' } },
    api: true,
  },
  'build start': {
    positionals: [],
    options: {
      ...API_OPTIONS,
      ...APP_ENV,
      feature: { type: 'string' },
      revision: { type: 'string' },
      wait: { type: 'boolean' },
    },
    api: true,
  },
  'build status': {
    positionals: ['build-id'],
    options: { ...API_OPTIONS, wait: { type: 'boolean' } },
    api: true,
  },
  'release approve': {
    positionals: ['build-id'],
    options: { ...API_OPTIONS, digest: { type: 'string' }, 'trust-root': { type: 'string' } },
    api: true,
  },
  install: {
    positionals: ['tenant', 'feature'],
    options: {
      ...API_OPTIONS,
      ...APP_ENV,
      artifact: { type: 'string' },
      grant: { type: 'string', multiple: true },
      collection: { type: 'string', multiple: true },
      operations: { type: 'string', multiple: true },
    },
    api: true,
  },
  disable: {
    positionals: ['tenant', 'feature'],
    options: { ...API_OPTIONS, ...APP_ENV, reason: { type: 'string' } },
    api: true,
  },
  rollback: {
    positionals: ['tenant', 'feature'],
    options: { ...API_OPTIONS, ...APP_ENV, reason: { type: 'string' } },
    api: true,
  },
  'installations list': { positionals: [], options: { ...API_OPTIONS, ...APP_ENV }, api: true },
  'dev trust': { positionals: [], options: { kit: { type: 'string' } }, api: false },
  'dev up': { positionals: [], options: { kit: { type: 'string' } }, api: false },
  'dev status': { positionals: [], options: {}, api: false },
  'dev down': { positionals: [], options: { purge: { type: 'boolean' } }, api: false },
  'dev pin': { positionals: ['config'], options: {}, api: false },
  'plan check': {
    positionals: ['plan'],
    options: {
      catalog: { type: 'string' },
      contract: { type: 'string' },
      json: { type: 'boolean' },
    },
    api: false,
  },
  'plan build': {
    positionals: ['plan'],
    options: {
      catalog: { type: 'string' },
      contract: { type: 'string' },
      out: { type: 'string' },
      json: { type: 'boolean' },
    },
    api: false,
  },
} as const satisfies Record<string, CommandSpec>;

type CommandName = keyof typeof COMMANDS;

function isCommand(name: string): name is CommandName {
  return Object.hasOwn(COMMANDS, name);
}

/** Parsed flags: strings, booleans and string lists. */
type Values = Readonly<
  Record<string, string | boolean | readonly (string | boolean)[] | undefined>
>;

function stringFlag(values: Values, name: string): string | undefined {
  const value = values[name];
  return typeof value === 'string' ? value : undefined;
}

function requiredFlag(values: Values, name: string): string {
  const value = stringFlag(values, name);
  if (value === undefined || value === '') throw new UsageError(`--${name} is required`);
  return value;
}

function listFlag(values: Values, name: string): readonly string[] {
  const value = values[name];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function seconds(values: Values, fallback: number): number {
  const text = stringFlag(values, 'timeout');
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!/^\d{1,6}$/u.test(text) || value < 1) {
    throw new UsageError('--timeout must be a whole number of seconds (1 to 999999)');
  }
  return value;
}

function readCa(io: CliIo, values: Values): string | undefined {
  const file = stringFlag(values, 'ca-file') ?? (io.env['EACHFORM_CA_FILE'] || undefined);
  if (file === undefined) return undefined;
  try {
    return readFileSync(file, 'utf8');
  } catch {
    throw new CliError(`cannot read the CA file ${file}`);
  }
}

/** A client from flags, environment and config file. */
function clientFor(io: CliIo, values: Values, timeoutMs: number): ManagementClient {
  const config = readConfig(io);
  const apiUrl = stringFlag(values, 'api-url') ?? (io.env['EACHFORM_API_URL'] || config.apiUrl);
  if (!apiUrl) {
    throw new UsageError(
      'no management URL: pass --api-url, set EACHFORM_API_URL, or run eachform login',
    );
  }
  const envToken = io.env['EACHFORM_TOKEN'];
  const token = envToken ? checkToken(envToken, 'EACHFORM_TOKEN') : config.token;
  if (!token) {
    throw new UsageError(
      'not logged in: run eachform login --api-url <url> --token-stdin, or set EACHFORM_TOKEN',
    );
  }
  const ca = readCa(io, values);
  return new ManagementClient({
    apiUrl,
    token,
    allowPlainHttp: values['allow-plain-http'] === true,
    timeoutMs,
    ...(ca === undefined ? {} : { ca }),
  });
}

/**
 * The probe of control planes without `GET /me`: a build id that cannot exist answers 404 to a
 * valid token.
 */
const PROBE_BUILD_ID = '00000000-0000-7000-8000-000000000000';

/** Text of a JSON object member, or undefined. */
function textAt(value: unknown, ...path: string[]): string | undefined {
  let current = value;
  for (const key of path) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = Reflect.get(current, key);
  }
  return typeof current === 'string' ? current : undefined;
}

/**
 * Checks the token with `GET /me` and returns who it is (`email in org (role)`). A control
 * plane without that route (404/405) gets the older probe instead and an unnamed identity.
 */
async function whoAmI(client: ManagementClient): Promise<string | undefined> {
  let response;
  try {
    response = await client.request('GET', '/me', { expect: [200] });
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
      await client.request('GET', `/builds/${PROBE_BUILD_ID}`, { expect: [404] });
      return undefined;
    }
    throw error;
  }
  const kind = textAt(response.body, 'kind');
  if (kind !== 'user_token') {
    throw new CliError(
      `that token is not a CLI token (it is a ${kind ?? 'unknown'} credential; runtime and build-worker credentials cannot use the CLI); nothing was saved`,
      { traceId: response.traceId },
    );
  }
  const email = textAt(response.body, 'user', 'email') ?? 'unknown user';
  const organization = textAt(response.body, 'organization', 'slug') ?? 'unknown organization';
  const role = textAt(response.body, 'role') ?? 'unknown role';
  return `${email} in ${organization} (${role})`;
}

async function login(io: CliIo, values: Values): Promise<void> {
  const apiUrlText = stringFlag(values, 'api-url') ?? io.env['EACHFORM_API_URL'];
  if (!apiUrlText) throw new UsageError('--api-url is required');
  const allowPlainHttp = values['allow-plain-http'] === true;
  const apiUrl = parseApiUrl(apiUrlText, allowPlainHttp).href.replace(/\/$/u, '');
  const flag = stringFlag(values, 'token');
  if (flag !== undefined && values['token-stdin'] === true) {
    throw new UsageError('pass either --token or --token-stdin, not both');
  }
  const raw =
    flag ??
    (values['token-stdin'] === true ? await io.readStdin() : (io.env['EACHFORM_TOKEN'] ?? ''));
  if (raw === '') {
    throw new UsageError(
      'pass the token with --token-stdin (preferred), --token or EACHFORM_TOKEN',
    );
  }
  const token = checkToken(raw, 'the token');
  const ca = readCa(io, values);
  const client = new ManagementClient({
    apiUrl,
    token,
    allowPlainHttp,
    timeoutMs: seconds(values, DEFAULT_TIMEOUT_MS / 1000) * 1000,
    ...(ca === undefined ? {} : { ca }),
  });
  let identity: string | undefined;
  try {
    identity = await whoAmI(client);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      throw new CliError(
        `the control plane at ${apiUrl} rejected the token (unknown, expired or revoked); nothing was saved`,
        { traceId: error.traceId },
      );
    }
    if (error instanceof ApiError && error.status === 403) {
      throw new CliError(
        `that token is not a CLI token (runtime and build-worker credentials cannot use the CLI); nothing was saved`,
        { traceId: error.traceId },
      );
    }
    throw error;
  }
  const path = writeConfig(io, { apiUrl, token });
  io.stdout(`logged in to ${apiUrl}${identity === undefined ? '' : ` as ${identity}`}`);
  io.stdout(`  token saved to ${path} (mode 0600)`);
}

function logout(io: CliIo): void {
  const path = configPath(io);
  io.stdout(removeConfig(io) ? `logged out: deleted ${path}` : `not logged in (no ${path})`);
}

function wait(values: Values): WaitOptions {
  const waiting = values['wait'] === true;
  return { wait: waiting, timeoutSeconds: seconds(values, 900), intervalMs: 2000 };
}

async function dispatch(
  io: CliIo,
  name: CommandName,
  positionals: readonly string[],
  values: Values,
) {
  if (name === 'login') return login(io, values);
  if (name === 'logout') return logout(io);
  if (name.startsWith('dev ')) return dev(io, name, positionals, values);
  if (name === 'plan check' || name === 'plan build') {
    const files = {
      plan: positionals[0] ?? '',
      catalog: requiredFlag(values, 'catalog'),
      contract: requiredFlag(values, 'contract'),
      json: values['json'] === true,
    };
    return name === 'plan check'
      ? planCheck(io, files)
      : planBuild(io, { ...files, out: requiredFlag(values, 'out') });
  }
  const waiting = values['wait'] === true;
  const timeoutMs = waiting
    ? DEFAULT_TIMEOUT_MS
    : seconds(values, DEFAULT_TIMEOUT_MS / 1000) * 1000;
  // Created on first use, so local argument and file checks report before settings problems.
  let client: ManagementClient | undefined;
  const context: CommandContext = {
    ...io,
    get client(): ManagementClient {
      client ??= clientFor(io, values, timeoutMs);
      return client;
    },
    json: values['json'] === true,
  };
  const [first = '', second = ''] = positionals;
  const target = () => ({
    app: check.app(requiredFlag(values, 'app')),
    environment: check.environment(requiredFlag(values, 'env')),
    tenant: check.tenant(first),
    feature: check.feature(second),
  });
  switch (name) {
    case 'contracts push':
      return contractsPush(
        context,
        first,
        check.app(requiredFlag(values, 'app')),
        check.environment(requiredFlag(values, 'env')),
      );
    case 'contracts activate':
      return contractsActivate(
        context,
        check.digest(first, 'contract digest'),
        check.app(requiredFlag(values, 'app')),
        check.environment(requiredFlag(values, 'env')),
      );
    case 'feature push': {
      const feature = stringFlag(values, 'feature');
      return featurePush(
        context,
        first,
        check.app(requiredFlag(values, 'app')),
        feature === undefined ? undefined : check.feature(feature),
      );
    }
    case 'build start': {
      const revisionText = requiredFlag(values, 'revision');
      if (!/^[1-9]\d{0,14}$/u.test(revisionText)) {
        throw new UsageError('--revision must be a positive integer');
      }
      return buildStart(
        context,
        {
          app: check.app(requiredFlag(values, 'app')),
          feature: check.feature(requiredFlag(values, 'feature')),
          revision: Number(revisionText),
          environment: check.environment(requiredFlag(values, 'env')),
        },
        wait(values),
      );
    }
    case 'build status':
      return buildStatus(context, check.uuid(first, 'build id'), wait(values));
    case 'release approve':
      return releaseApprove(
        context,
        check.uuid(first, 'build id'),
        check.digest(requiredFlag(values, 'digest'), '--digest'),
        stringFlag(values, 'trust-root'),
      );
    case 'install':
      return install(
        context,
        target(),
        check.digest(requiredFlag(values, 'artifact'), '--artifact'),
        listFlag(values, 'grant').map((grant) => check.name(grant, '--grant (a permission name)')),
        listFlag(values, 'collection').map((collection) => check.name(collection, '--collection')),
        collectionOperations(listFlag(values, 'operations')),
      );
    case 'disable':
    case 'rollback': {
      const reason = requiredFlag(values, 'reason').trim();
      if (reason.length === 0 || reason.length > 1000) {
        throw new UsageError('--reason must be 1 to 1000 characters');
      }
      return changeInstallation(context, name, target(), reason);
    }
    case 'installations list':
      return installationsList(
        context,
        check.app(requiredFlag(values, 'app')),
        check.environment(requiredFlag(values, 'env')),
      );
    default:
      throw new UsageError('unknown command');
  }
}

const RECORD_OPERATIONS = new Set(['read', 'list', 'create', 'update', 'transition']);

/** `--operations <collection>=<op>[,<op>]` flags as the API's `collectionOperations`. */
function collectionOperations(flags: readonly string[]): Record<string, string[]> {
  const granted: Record<string, string[]> = {};
  for (const flag of flags) {
    const at = flag.indexOf('=');
    const collection = check.name(at < 0 ? flag : flag.slice(0, at), '--operations collection');
    const operations = at < 0 ? [] : flag.slice(at + 1).split(',');
    if (operations.length === 0 || !operations.every((op) => RECORD_OPERATIONS.has(op))) {
      throw new UsageError(
        '--operations must be <collection>=<op>[,<op>] with ops from read, list, create, update, transition',
      );
    }
    if (Object.hasOwn(granted, collection)) {
      throw new UsageError(`--operations names ${collection} twice`);
    }
    granted[collection] = [...new Set(operations)].toSorted();
  }
  return granted;
}

async function dev(
  io: CliIo,
  name: CommandName,
  positionals: readonly string[],
  values: Values,
): Promise<void> {
  const devIo = io.dev ?? nodeDevIo(io);
  const kit = stringFlag(values, 'kit');
  switch (name) {
    case 'dev trust':
      return devTrust(devIo, { kit });
    case 'dev up':
      return devUp(devIo, { kit });
    case 'dev status':
      return devStatus(devIo);
    case 'dev down':
      return devDown(devIo, { purge: values['purge'] === true });
    case 'dev pin':
      return devPin(devIo, positionals[0] ?? '');
    default:
      throw new UsageError('unknown command');
  }
}

/** Splits `argv` into a command name (one or two words) and the rest. */
function resolveCommand(argv: readonly string[]): { name: CommandName; rest: readonly string[] } {
  const [first = '', second = ''] = argv;
  const two = `${first} ${second}`;
  if (isCommand(two)) return { name: two, rest: argv.slice(2) };
  if (isCommand(first)) return { name: first, rest: argv.slice(1) };
  const group = Object.keys(COMMANDS).filter((name) => name.startsWith(`${first} `));
  if (group.length > 0) {
    throw new UsageError(
      `${first} needs a subcommand: ${group.map((name) => name.split(' ')[1]).join(', ')}`,
    );
  }
  throw new UsageError(`unknown command ${printable(first, 60)}; run eachform --help`);
}

/**
 * Runs one CLI invocation and returns its exit code. Never throws: errors are printed to stderr
 * (with the request's trace id for API errors).
 */
export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  try {
    if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
      io.stdout(USAGE);
      return argv.length === 0 ? 2 : 0;
    }
    if (argv[0] === '--version' || argv[0] === 'version') {
      io.stdout(versionBanner());
      return 0;
    }
    const { name, rest } = resolveCommand(argv);
    const spec: CommandSpec = COMMANDS[name];
    let parsed;
    try {
      parsed = parseArgs({
        args: [...rest],
        options: spec.options,
        allowPositionals: true,
        strict: true,
      });
    } catch (error) {
      throw new UsageError(
        `${name}: ${error instanceof Error ? error.message : 'invalid arguments'}`,
      );
    }
    if (parsed.positionals.length !== spec.positionals.length) {
      const expected = spec.positionals.map((positional) => `<${positional}>`).join(' ');
      throw new UsageError(`usage: eachform ${name}${expected ? ` ${expected}` : ''} [options]`);
    }
    await dispatch(io, name, parsed.positionals, parsed.values);
    return 0;
  } catch (error) {
    if (error instanceof CliError) {
      io.stderr(`error: ${error.message}`);
      if (error.traceId !== undefined) io.stderr(`trace id: ${error.traceId}`);
      return error.exitCode;
    }
    io.stderr(
      `error: unexpected failure: ${printable(error instanceof Error ? error.message : String(error), 300)}`,
    );
    return 1;
  }
}
