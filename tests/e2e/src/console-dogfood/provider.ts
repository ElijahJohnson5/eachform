// What the providers in the DF-9 story do outside the browser, through the real CLI and the
// control plane's API, never by writing to its tables:
//
// - Eachform, the provider of the Console (`console` app), as its operator: a CLI token from the
//   Console's own CLI tokens page, the provider suite for `publication.approve` (ADR-0026), the
//   release-guard template (shipped, then offered to Studio), and the guard rollout report.
// - Northwind, a provider of its own application (`fieldservice`): it offers Equipment Management
//   to its tenants, and two of them ask for it through Studio's control-plane API, exactly as a
//   host's Studio relay does (broker exchange, then the offer's preview and publication), so
//   Northwind has requests waiting for review in its own Console.
import { randomBytes } from 'node:crypto';

import type { Browser } from 'playwright';

import { capture, REPO } from '../managed/service.ts';
import {
  CONSOLE_APP_ENV,
  type ConsoleStack,
  FIELDSERVICE_APP_ENV,
  OPERATOR,
  PASSWORD,
} from './stack.ts';

type Json = Record<string, unknown>;

const FIELDOPS = `${REPO}apps/reference-field-service/eachform`;
const FIXTURES = `${REPO}tests/e2e/fixtures`;
export const GUARD_FEATURE = 'console-release-guard';
export const EQUIPMENT = 'equipment-management';

export function prop(value: unknown, ...path: (string | number)[]): unknown {
  let at = value;
  for (const key of path) {
    at = typeof at === 'object' && at !== null ? Reflect.get(at, key) : undefined;
  }
  return at;
}

/** Polls `check` until it returns a value; a generous "not hung" ceiling. */
export async function eventually<T>(
  what: string,
  check: () => Promise<T | undefined>,
  timeoutMs = 240_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- polling
      const value = await check();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(
    `timed out waiting for ${what}${last === undefined ? '' : `: ${last instanceof Error ? last.message : JSON.stringify(last)}`}`,
  );
}

/** `eachform …--json` with `token`; throws on a non-zero exit. */
export async function cli(stack: ConsoleStack, token: string, ...args: string[]): Promise<Json> {
  const result = await stack.cli(token, args);
  if (result.code !== 0) {
    throw new Error(
      `eachform ${args.join(' ')} exited ${result.code}:\n${result.stderr}${result.stdout}`,
    );
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the CLI's JSON answer
  return JSON.parse(result.stdout) as Json;
}

/**
 * The operator's CLI token, made on the Console's CLI tokens page as an operator would (the five
 * user scopes; the secret is read from the page once and kept in memory).
 */
export async function operatorToken(browser: Browser, stack: ConsoleStack): Promise<string> {
  const context = await browser.newContext({ baseURL: stack.managementUrl });
  const page = await context.newPage();
  await page.goto('/login');
  await page.getByLabel('Email').fill(OPERATOR);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/dashboard');
  await page.goto('/orgs/eachform/tokens');
  await page.getByLabel('Name').fill('df9-operator');
  for (const scope of [
    'contracts:write',
    'drafts:write',
    'builds:write',
    'releases:approve',
    'installations:write',
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one checkbox at a time
    await page.locator(`input[name="scopes[]"][value="${scope}"]`).check();
  }
  await page.getByRole('button', { name: 'Create token' }).click();
  const shown = page.getByLabel('token', { exact: true });
  await shown.waitFor();
  const token = (await shown.textContent())?.trim() ?? '';
  await context.close();
  if (!token.startsWith('efm_')) throw new Error('the CLI tokens page showed no token');
  return token;
}

/**
 * Eachform's release-guard template for the Console: the provider suite for
 * `publication.approve` first (a guard is approved only with passing evidence), then `ship`
 * (push, build with the suite, approve; installed for no one) and `templates offer`.
 */
export async function offerReleaseGuard(stack: ConsoleStack, token: string): Promise<Json> {
  await cli(
    stack,
    token,
    'suites',
    'push',
    `${FIXTURES}/console-release-guard.suite.json`,
    '--feature',
    GUARD_FEATURE,
    // Suites belong to the application, not an environment: `--env` is refused here.
    '--app',
    'console',
  );
  const shipped = await cli(
    stack,
    token,
    'ship',
    `${FIXTURES}/console-release-guard`,
    '--yes',
    ...CONSOLE_APP_ENV,
  );
  await cli(
    stack,
    token,
    'templates',
    'offer',
    '--yes',
    GUARD_FEATURE,
    '--fixtures',
    `${FIXTURES}/console-release-guard.preview.json`,
    // Without the catalog it was planned against, the policy cannot classify the change.
    '--catalog-digest',
    stack.setup.catalogDigest,
    ...CONSOLE_APP_ENV,
  );
  return shipped;
}

/**
 * Reports the Console's guard rollout for Northwind by hand (ADR-0026 §7): the Console has no
 * guard fleet, so nothing reports it for the operator, and Studio says "deploying" until someone
 * does.
 */
export async function reportRollout(
  stack: ConsoleStack,
  token: string,
  generation: number,
  artifact: string,
): Promise<Json> {
  return cli(
    stack,
    token,
    'guard-rollout',
    'report',
    '--tenant',
    stack.setup.northwindTenant,
    '--hook',
    'publication.approve',
    '--state',
    'open',
    '--generation',
    String(generation),
    '--guard',
    `${GUARD_FEATURE}=${artifact}`,
    ...CONSOLE_APP_ENV,
  );
}

/** Northwind registers its app's contract and offers Equipment Management to its tenants. */
export async function northwindOffers(stack: ConsoleStack): Promise<void> {
  const token = stack.setup.tokens.northwindOwner;
  const contract = await cli(
    stack,
    token,
    'contracts',
    'push',
    `${FIELDOPS}/contracts/fieldservice.contract.json`,
    '--catalog',
    `${FIELDOPS}/contracts/fieldservice.catalog.json`,
    ...FIELDSERVICE_APP_ENV,
  );
  await cli(
    stack,
    token,
    'contracts',
    'activate',
    String(contract['digest']),
    ...FIELDSERVICE_APP_ENV,
  );
  const out = `${stack.config.dir}/bundles/${EQUIPMENT}`;
  const built = await capture(
    process.execPath,
    [
      '--conditions=@eachform/source',
      `${REPO}packages/cli/src/bin.ts`,
      'plan',
      'build',
      `${FIELDOPS}/plans/${EQUIPMENT}.plan.json`,
      '--catalog',
      `${FIELDOPS}/contracts/fieldservice.catalog.json`,
      '--contract',
      `${FIELDOPS}/contracts/fieldservice.contract.json`,
      '--out',
      out,
    ],
    { PATH: process.env['PATH'] ?? '' },
  );
  if (built.code !== 0) throw new Error(`plan build exited ${built.code}: ${built.stderr}`);
  await cli(stack, token, 'ship', out, '--yes', ...FIELDSERVICE_APP_ENV);
  await cli(
    stack,
    token,
    'templates',
    'offer',
    '--yes',
    EQUIPMENT,
    '--fixtures',
    `${FIELDOPS}/previews/${EQUIPMENT}.preview.json`,
    '--catalog-digest',
    String(prop(contract, 'catalog', 'digest')),
    ...FIELDSERVICE_APP_ENV,
  );
}

/** A one-call Studio session for `tenant`'s admin, from Northwind's app's broker. */
async function session(stack: ConsoleStack, tenant: string): Promise<string> {
  const response = await fetch(`${stack.managementUrl}/api/v1/studio/sessions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${stack.setup.tokens.fieldserviceBroker}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      tenantExternalId: tenant,
      actorId: `${tenant}-admin`,
      role: 'admin',
      nonce: randomBytes(16).toString('hex'),
      audience: 'studio',
    }),
  });
  const body: unknown = await response.json();
  if (response.status !== 201)
    throw new Error(`Studio exchange answered ${response.status}: ${JSON.stringify(body)}`);
  return String(prop(body, 'token'));
}

async function studioCall(
  stack: ConsoleStack,
  tenant: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${stack.managementUrl}/api/v1/studio/${path}`, {
    method,
    headers: {
      authorization: `Bearer ${await session(stack, tenant)}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

/**
 * `tenant` asks Northwind for the Equipment Management template through Studio's API; under
 * Northwind's "Review everything" it waits for Northwind's review. Returns the request id.
 */
export async function tenantAsks(stack: ConsoleStack, tenant: string): Promise<string> {
  const features = await studioCall(stack, tenant, 'GET', 'features');
  const listed = prop(features.body, 'features');
  const feature: unknown = Array.isArray(listed)
    ? listed.find((item) => prop(item, 'feature') === EQUIPMENT)
    : undefined;
  const offerId = prop(feature, 'offers', 0, 'id');
  if (typeof offerId !== 'string')
    throw new Error(`no ${EQUIPMENT} offer: ${JSON.stringify(features.body)}`);
  const preview = await studioCall(stack, tenant, 'GET', `offers/${offerId}/preview`);
  if (preview.status !== 200)
    throw new Error(`offer preview answered ${JSON.stringify(preview.body)}`);
  const asked = await studioCall(stack, tenant, 'POST', `offers/${offerId}/publication`, {
    bindingDigest: String(prop(preview.body, 'binding', 'digest')),
  });
  if (asked.status !== 201)
    throw new Error(`publication request answered ${JSON.stringify(asked.body)}`);
  return String(prop(asked.body, 'id'));
}

/** Approving request `id` of Northwind's app through the API with Northwind's owner token. */
export async function approveByApi(
  stack: ConsoleStack,
  id: string,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(
    `${stack.managementUrl}/api/v1/apps/fieldservice/environments/development/reviews/${id}/approve`,
    { method: 'POST', headers: { authorization: `Bearer ${stack.setup.tokens.northwindOwner}` } },
  );
  return { status: response.status, body: await response.json() };
}

/**
 * The operator turns Eachform's guard off or on for Northwind (`eachform disable|enable`, never
 * guarded, D4). Northwind cannot: it is a provider feature, which Studio does not turn off.
 */
export async function switchGuard(
  stack: ConsoleStack,
  token: string,
  to: 'disable' | 'enable',
): Promise<Json> {
  return cli(
    stack,
    token,
    to,
    GUARD_FEATURE,
    '--tenant',
    stack.setup.northwindTenant,
    '--reason',
    to === 'disable' ? 'Northwind asked to approve a release' : 'Back on',
    '--yes',
    ...CONSOLE_APP_ENV,
  );
}

/** Northwind turns Equipment Management off or on for one of its own tenants (never guarded). */
export async function northwindSwitches(
  stack: ConsoleStack,
  tenant: string,
  to: 'disable' | 'enable',
): Promise<Json> {
  return cli(
    stack,
    stack.setup.tokens.northwindOwner,
    to,
    EQUIPMENT,
    '--tenant',
    tenant,
    '--reason',
    'D4 check while a guard is live',
    '--yes',
    ...FIELDSERVICE_APP_ENV,
  );
}
