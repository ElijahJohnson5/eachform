/** `eachform login` / `logout`, and the management API client every other command uses. */

import { readFileSync } from 'node:fs';

import type { CliIo } from './cli-io.ts';
import { checkToken, configPath, readConfig, removeConfig, writeConfig } from './config.ts';
import { ApiError, CliError, UsageError } from './errors.ts';
import { seconds, stringFlag } from './flags.ts';
import type { Values } from './flags.ts';
import { DEFAULT_TIMEOUT_MS, ManagementClient, parseApiUrl } from './http.ts';
import type { Project } from './project.ts';

export function readCa(io: CliIo, values: Values): string | undefined {
  const file = stringFlag(values, 'ca-file') ?? (io.env['EACHFORM_CA_FILE'] || undefined);
  if (file === undefined) return undefined;
  try {
    return readFileSync(file, 'utf8');
  } catch {
    throw new CliError(`cannot read the CA file ${file}`);
  }
}

const sameUrl = (a: string, b: string): boolean =>
  a.replace(/\/+$/u, '') === b.replace(/\/+$/u, '');

/**
 * A client from flags, environment and config file. The project file's `apiUrl` never redirects
 * the token: when the stored login is for another control plane, this refuses (EF0162).
 */
export function clientFor(
  io: CliIo,
  values: Values,
  timeoutMs: number,
  project?: Project,
): ManagementClient {
  const config = readConfig(io);
  const explicit = stringFlag(values, 'api-url') ?? (io.env['EACHFORM_API_URL'] || undefined);
  const apiUrl = explicit ?? config.apiUrl;
  const linked = project?.file.apiUrl;
  if (!apiUrl) {
    throw new UsageError(
      `not logged in${linked === undefined ? '' : ` to ${linked}`}: no management URL`,
      {
        code: 'EF0160',
        fix: `Run \`eachform login --api-url ${linked ?? '<url>'} --token-stdin\`, or set EACHFORM_API_URL and EACHFORM_TOKEN.`,
      },
    );
  }
  if (explicit === undefined && linked !== undefined && !sameUrl(linked, apiUrl)) {
    throw new CliError(
      `${project?.path ?? 'eachform.json'} is linked to ${linked}, but you are logged in to ${apiUrl}`,
      { code: 'EF0162' },
    );
  }
  const envToken = io.env['EACHFORM_TOKEN'];
  const token = envToken ? checkToken(envToken, 'EACHFORM_TOKEN') : config.token;
  if (!token) {
    throw new UsageError('not logged in: no token', {
      code: 'EF0160',
      fix: `Run \`eachform login --api-url ${apiUrl} --token-stdin\`, or set EACHFORM_TOKEN.`,
    });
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
export async function whoAmI(client: ManagementClient): Promise<string | undefined> {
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

export async function login(io: CliIo, values: Values): Promise<void> {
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

export function logout(io: CliIo): void {
  const path = configPath(io);
  io.stdout(removeConfig(io) ? `logged out: deleted ${path}` : `not logged in (no ${path})`);
}
