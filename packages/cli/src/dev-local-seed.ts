/**
 * Provisioning the local control plane for `eachform dev --local` (ADR-0034), so `link`, `dev`
 * and `doctor` work without a click. DEVELOPMENT ONLY, and it says so wherever it prints.
 *
 * One command does it: `management eachform:seed-dev --app <app> --environment <env>
 * [--tenant <id>] [--runtime-credential] [--studio-broker] [--cli-token] [--build-worker] --json`
 * (it refuses to run with APP_ENV=production). It creates, when missing, organization `acme`, the
 * users `{owner,engineer,publisher,viewer}@acme.test` with the password `password`, the app, a
 * test environment and the dev tenant (mapped, Studio on), through the Console's own actions as
 * the seeded owner (validation, audit), and prints one JSON line with the environment id and the
 * tokens asked for. Each token it mints replaces the earlier one of the same name, so the CLI asks
 * only for the tokens it lacks: the others (and the containers holding them) keep working.
 *
 * On a warm run nothing is seeded: the stored CLI token still answers `/me`, and the control
 * plane's own API (`GET /apps/{app}`, `…/tenants`) shows the environment the stored tokens belong
 * to and the dev tenant opted in to Studio. The tokens go to 0600 files in `.eachform/stack/`.
 */

import { CliError, printable } from './errors.ts';

export const LOCAL_ORG = 'acme';
export const LOCAL_OWNER = 'owner@acme.test';
/** The seeded users' password: a fixed, public dev value (never for anything but the local stack). */
export const LOCAL_PASSWORD = 'password';

/** The fetch the warm-run checks use (global fetch; tests fake it). */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface SeedTarget {
  readonly app: string;
  readonly environment: string;
  readonly tenant: string | undefined;
}

/** The tokens `seed-dev` can mint, by the name of their file in `.eachform/stack/`. */
export const TOKEN_FILES = {
  runtime: 'runtime-token',
  studioBroker: 'studio-broker-token',
  cli: 'cli-token',
  buildWorker: 'build-worker-token',
} as const;
export type TokenName = keyof typeof TOKEN_FILES;
export const TOKEN_NAMES: readonly TokenName[] = ['runtime', 'studioBroker', 'cli', 'buildWorker'];

const FLAGS: Readonly<Record<TokenName, string>> = {
  runtime: '--runtime-credential',
  studioBroker: '--studio-broker',
  cli: '--cli-token',
  buildWorker: '--build-worker',
};

/** What `seed-dev --json` printed. */
export interface Seeded {
  readonly environmentId: string;
  readonly tenant: string | undefined;
  readonly tokens: Readonly<Partial<Record<TokenName, string>>>;
}

/** The `eachform:seed-dev` arguments for the target and the tokens wanted. */
export function seedArgs(target: SeedTarget, tokens: readonly TokenName[]): string[] {
  return [
    'eachform:seed-dev',
    '--app',
    target.app,
    '--environment',
    target.environment,
    ...(target.tenant === undefined ? [] : ['--tenant', target.tenant]),
    ...tokens.map((name) => FLAGS[name]),
    '--json',
  ];
}

const get = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
const TOKEN = /^efm_[a-z]{1,2}_[A-Za-z0-9_-]{16,256}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function failed(why: string): never {
  throw new CliError(`eachform:seed-dev ${why}`, { code: 'EF0406' });
}

/**
 * Reads the one `{"seed":"eachform-dev",…}` line of the command's output and checks it holds
 * the environment id and every token asked for.
 */
export function parseSeed(output: string, asked: readonly TokenName[]): Seeded {
  let document: unknown;
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (get(parsed, 'seed') === 'eachform-dev') document = parsed;
    } catch {
      // Not the seed line (a log line in JSON, cut short, …).
    }
  }
  if (document === undefined) failed('printed no result line');
  const environmentId = get(get(document, 'environment'), 'id');
  if (typeof environmentId !== 'string' || !UUID.test(environmentId)) {
    failed('printed no environment id');
  }
  const tenant = get(get(document, 'tenant'), 'externalId');
  const issued = get(document, 'tokens');
  const tokens: Partial<Record<TokenName, string>> = {};
  for (const name of asked) {
    const token = get(issued, name);
    if (typeof token !== 'string' || !TOKEN.test(token)) {
      failed(
        `printed no ${name} token (${typeof token === 'string' ? printable(token.slice(0, 8), 8) : typeof token})`,
      );
    }
    tokens[name] = token;
  }
  return {
    environmentId,
    tenant: typeof tenant === 'string' ? tenant : undefined,
    tokens,
  };
}

/** A GET of the local management API with `token`; `undefined` for anything but a 200. */
async function getJson(fetchFn: Fetch, url: string, token: string, path: string): Promise<unknown> {
  try {
    const response = await fetchFn(`${url}/api/v1${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return undefined;
    }
    return await response.json();
  } catch {
    return undefined;
  }
}

/** What the stored state of `.eachform/stack/` says about the control plane. */
export interface Stored {
  readonly environmentId: string | undefined;
  readonly tokens: Readonly<Partial<Record<TokenName, string>>>;
}

/** What {@link plan} decided. */
export interface Plan {
  /** Whether to run `seed-dev` at all. */
  readonly seed: boolean;
  /** The tokens to ask it for. */
  readonly tokens: TokenName[];
  /**
   * Whether the stored CLI token answered, so the plan saw the control plane. When it did not,
   * the environment may be another one (a reset database): compare its id after seeding.
   */
  readonly verified: boolean;
}

/**
 * The tokens to ask `seed-dev` for, or `seed: false` when the control plane already matches the
 * stored state (warm run).
 */
export async function plan(
  fetchFn: Fetch,
  url: string,
  target: SeedTarget,
  stored: Stored,
): Promise<Plan> {
  const missing = TOKEN_NAMES.filter((name) => stored.tokens[name] === undefined);
  const cli = stored.tokens.cli;
  const me = cli === undefined ? undefined : await getJson(fetchFn, url, cli, '/me');
  if (me === undefined) {
    return {
      seed: true,
      tokens: missing.includes('cli') ? missing : [...missing, 'cli'],
      verified: false,
    };
  }
  const segment = encodeURIComponent;
  const app = await getJson(fetchFn, url, cli ?? '', `/apps/${segment(target.app)}`);
  const environments = get(app, 'environments');
  const environment = Array.isArray(environments)
    ? environments.find((env) => get(env, 'name') === target.environment)
    : undefined;
  const sameEnvironment =
    stored.environmentId !== undefined && get(environment, 'id') === stored.environmentId;
  if (!sameEnvironment) {
    // A new environment (or a database that was reset): the environment tokens are stale.
    const stale: TokenName[] = ['runtime', 'studioBroker'];
    return { seed: true, tokens: [...new Set([...missing, ...stale])], verified: true };
  }
  let tenantReady = true;
  if (target.tenant !== undefined) {
    const listed = await getJson(
      fetchFn,
      url,
      cli ?? '',
      `/apps/${segment(target.app)}/environments/${segment(target.environment)}/tenants`,
    );
    const tenants = get(listed, 'tenants');
    tenantReady =
      Array.isArray(tenants) &&
      tenants.some(
        (tenant) =>
          get(tenant, 'externalId') === target.tenant && get(tenant, 'studioEnabled') === true,
      );
  }
  return { seed: missing.length > 0 || !tenantReady, tokens: missing, verified: true };
}
