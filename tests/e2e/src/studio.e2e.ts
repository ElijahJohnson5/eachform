// M1 Studio gate (docs/eachform-self-service-implementation-plan.md §5.1 and §11) against a real
// control plane and the built reference app: management (Laravel Rust) with its own control
// database, S3, the FieldOps Studio relay (`@eachform/server/studio`) and Chromium. The broker
// credential and tenant opt-in go through the provider Console, as an owner would do it.
//
// Two mapped tenants: Acme (`tenant-a`) and Birch (`tenant-b`); the tenant-switch scenario maps a
// third, Cedar (`tenant-c`), in the Console. The scenarios share one control plane and run in
// order; the last one revokes the broker.
//
// What the management suites already cover at the HTTP-handler level (apps/management/tests):
// api_studio.rs (hashing, nonce and session replay, scope, delegated admin, expiry with
// app.travel, tenant disable, broker revocation, Console issuance) and studio_drafts.rs
// (idempotent save, cross-tenant/environment/app 404, provider/worker paths refuse tenant drafts,
// DB constraints). This suite proves the same properties end to end through the host relay and the
// real wire, and adds what only the host can show: API-token, origin and CSRF refusal at the
// relay, host role downgrade and logout, switching organizations within one host session (and a
// second tab left open on the old one), real-time session expiry, and that the browser never
// talks to the control plane.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';

import { chromium, type Browser, type Page, type Response as PlaywrightResponse } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { deleteSession } from '../../../apps/reference-field-service/src/server/auth/sessions.ts';
import {
  closeDb,
  getDb,
  getPool,
} from '../../../apps/reference-field-service/src/server/db/client.ts';
import { seed } from '../../../apps/reference-field-service/src/server/db/seed.ts';
import { setup as resetAppDatabase } from '../../../apps/reference-field-service/src/test/global-setup.ts';
import { call, JOBS, sessionCookie, TENANTS, USERS } from './harness.ts';
import {
  APP,
  ENVIRONMENT,
  MANAGEMENT_PASSWORD,
  MANAGEMENT_USERS,
  ManagedStack,
  ORG,
  recreateDatabase,
  REPO,
  withDatabase,
} from './managed/stack.ts';
import { signIn } from './pages.ts';

const STATE = `${REPO}target/e2e-studio`;
const CONTROL_DATABASE = 'eachform_control_e2e_studio';
const ENV_PATH = `/orgs/${ORG}/apps/${APP}/environments/${ENVIRONMENT}`;
const RELAY = '/api/eachform/studio';
const CSRF = 'x-eachform-request';
const INSTANCE = 'x-eachform-studio-instance';
/** Studio's page-mode settings page in the reference app. */
const STUDIO_PAGE = '/settings/customize';
/** Studio sessions live 60 s (apps/management/src/actions/studio.rs). */
const SESSION_SECONDS = 60;

interface Draft {
  readonly featureId: string;
  readonly draftId: string;
  readonly slug: string;
  readonly revision: number;
  readonly sourceDigest: string;
}

let stack: ManagedStack;
let browser: Browser;
let owner: Page;
let broker = '';
let acmeDraft: Draft;
let birchDraft: Draft;

// --- helpers -----------------------------------------------------------------------------------

function field(body: unknown, key: string): unknown {
  return typeof body === 'object' && body !== null ? Reflect.get(body, key) : undefined;
}

/** The session token of an exchange response body. */
function tokenOf(body: unknown): string {
  const token = field(body, 'token');
  if (typeof token !== 'string') throw new Error(`no session token in ${JSON.stringify(body)}`);
  return token;
}

/** The `expiresAt` of an exchange response body, in epoch milliseconds. */
function expiryOf(body: unknown): number {
  const value = field(body, 'expiresAt');
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) throw new Error(`no session expiry in ${JSON.stringify(body)}`);
  return ms;
}

/** A Studio draft response body, checked field by field. */
function draftOf(body: unknown): Draft {
  const [featureId, draftId, slug, revision, sourceDigest] = [
    'featureId',
    'draftId',
    'slug',
    'revision',
    'sourceDigest',
  ].map((key) => field(body, key));
  if (
    typeof featureId !== 'string' ||
    typeof draftId !== 'string' ||
    typeof slug !== 'string' ||
    typeof revision !== 'number' ||
    typeof sourceDigest !== 'string'
  ) {
    throw new Error(`not a Studio draft: ${JSON.stringify(body)}`);
  }
  return { featureId, draftId, slug, revision, sourceDigest };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function managementSession(email: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: stack.managementUrl });
  const page = await context.newPage();
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(MANAGEMENT_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/dashboard');
  return page;
}

/** Issues a Studio broker credential in the Console as the owner; returns the one-time token. */
async function issueBroker(name: string): Promise<string> {
  await owner.goto(`${ENV_PATH}/credentials`);
  await owner.getByLabel('Name').fill(name);
  await owner.getByLabel('Issue a Studio broker credential').check();
  await owner.getByRole('button', { name: 'Issue credential' }).click();
  const token = owner.getByLabel('credential', { exact: true });
  await token.waitFor();
  return (await token.textContent())?.trim() ?? '';
}

/** Revokes a credential by name in the Console (accepting the confirmation). */
async function revokeBroker(name: string): Promise<void> {
  await owner.goto(`${ENV_PATH}/credentials`);
  const row = owner.getByRole('row').filter({ hasText: name });
  owner.once('dialog', (dialog) => void dialog.accept());
  await row.getByRole('button', { name: 'Revoke' }).click();
  await row.getByText('revoked', { exact: true }).waitFor();
}

/** Turns Studio on or off for a mapped tenant on the environment page. */
async function setStudio(tenant: string, enabled: boolean): Promise<void> {
  await owner.goto(ENV_PATH);
  const item = owner
    .getByRole('listitem')
    .filter({ has: owner.locator('code').getByText(tenant, { exact: true }) });
  const want = enabled ? 'Disable Studio' : 'Enable Studio';
  if ((await item.getByRole('button', { name: want }).count()) > 0) return;
  await item.getByRole('button', { name: enabled ? 'Enable Studio' : 'Disable Studio' }).click();
  await item.getByRole('button', { name: want }).waitFor();
}

/**
 * A browser-shaped request to the host relay: session cookie, CSRF header, exact origin. An
 * override with an empty value removes that header.
 */
function relay(
  method: 'GET' | 'POST',
  operation: string,
  cookie: string,
  overrides: Record<string, string> = {},
) {
  const headers: Record<string, string> = {
    cookie,
    [CSRF]: '1',
    origin: stack.appUrl,
    'sec-fetch-site': 'same-origin',
    ...overrides,
  };
  for (const [name, value] of Object.entries(headers)) if (value === '') delete headers[name];
  return call(method, `${RELAY}/${operation}`, { base: stack.appUrl, headers });
}

/** A direct control-plane request (what only the host backend may do). */
function controlPlane(method: 'GET' | 'POST', path: string, token: string, body?: unknown) {
  return call(method, `/api/v1/studio/${path}`, {
    base: stack.managementUrl,
    token,
    ...(body === undefined ? {} : { body }),
  });
}

function exchange(token: string, tenant: string, nonce = randomUUID(), actor = 'e2e-admin') {
  return controlPlane('POST', 'sessions', token, {
    tenantExternalId: tenant,
    actorId: actor,
    role: 'admin',
    audience: 'studio',
    nonce,
  });
}

async function session(tenant: string): Promise<string> {
  const issued = await exchange(broker, tenant);
  expect(issued.status).toBe(201);
  return tokenOf(issued.body);
}

/** Maps a host tenant in the Console as the owner. */
async function mapTenant(tenant: string, name: string): Promise<void> {
  await owner.goto(ENV_PATH);
  await owner.getByLabel('Host tenant id').fill(tenant);
  await owner.getByLabel('Name (optional)').fill(name);
  await owner.getByRole('button', { name: 'Map tenant' }).click();
  await owner
    .getByRole('listitem')
    .filter({ has: owner.locator('code').getByText(tenant, { exact: true }) })
    .waitFor();
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** Status and parsed body of a response the page itself made. */
async function answer(response: Promise<PlaywrightResponse>): Promise<Answer> {
  const settled = await response;
  return { status: settled.status(), body: await settled.json() };
}

/** Loads Studio's page and returns Studio's own capabilities request's answer. */
async function openStudio(page: Page): Promise<Answer> {
  const capabilities = page.waitForResponse((r) => r.url().endsWith(`${RELAY}/capabilities`));
  await page.goto(STUDIO_PAGE);
  return answer(capabilities);
}

/** The relay binding Studio got with its capabilities answer (and sends on every request). */
function instanceOf(opened: Answer): string {
  const instance = field(opened.body, 'instance');
  if (typeof instance !== 'string') throw new Error(`no instance in ${JSON.stringify(opened)}`);
  return instance;
}

/**
 * Saves the M1 fixture draft from the page, the way Studio's own requests go (CSRF header and
 * Studio's instance binding), and reads it back. Studio no longer shows a button for this test
 * fixture; the API and its tenant scoping are what this suite proves.
 */
async function saveInStudio(
  page: Page,
  instance: string,
): Promise<{ saved: Answer; read: Answer }> {
  const bound = { [INSTANCE]: instance };
  const saved = await fromPage(page, 'POST', 'drafts', bound);
  const savedBody: unknown = JSON.parse(saved.text);
  const read = await fromPage(page, 'GET', `drafts/${String(field(savedBody, 'draftId'))}`, bound);
  return {
    saved: { status: saved.status, body: savedBody },
    read: { status: read.status, body: JSON.parse(read.text) },
  };
}

/**
 * A relay request made by the page's own JavaScript: the browser's cookies and fetch metadata,
 * nothing the test adds except the CSRF header and `headers`.
 */
function fromPage(
  page: Page,
  method: 'GET' | 'POST',
  operation: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string }> {
  return page.evaluate(
    async (init) => {
      const response = await fetch(init.url, {
        method: init.method,
        headers: init.headers,
        credentials: 'same-origin',
      });
      return { status: response.status, text: await response.text() };
    },
    { url: `${RELAY}/${operation}`, method, headers: { [CSRF]: '1', ...headers } },
  );
}

/** Switches the host session's organization with the header's switcher, as a user would. */
async function switchOrganization(page: Page, name: string): Promise<void> {
  await page.getByLabel('Organization').selectOption({ label: name });
  await page.getByRole('button', { name: 'Switch organization' }).click();
  // The header names the active organization next to the user; the switcher lands on /jobs.
  await page
    .getByRole('banner')
    .getByText(new RegExp(`^${name} · ${USERS.consultant.name} `))
    .waitFor();
  await page.waitForURL('**/jobs');
}

async function setHostRole(userId: string, role: string): Promise<void> {
  await getPool().query('UPDATE memberships SET role = $1 WHERE user_id = $2', [role, userId]);
}

// --- the stack ---------------------------------------------------------------------------------

beforeAll(async () => {
  const adminUrl = process.env['E2E_CONTROL_ADMIN_URL'];
  const appDatabaseUrl = process.env['DATABASE_URL'];
  if (!adminUrl || !appDatabaseUrl) {
    throw new Error(
      'E2E_CONTROL_ADMIN_URL and DATABASE_URL are not set: run `mise run e2e:managed`',
    );
  }
  rmSync(STATE, { recursive: true, force: true });
  await resetAppDatabase();
  await seed(getDb());
  await recreateDatabase(adminUrl, CONTROL_DATABASE);

  const [management, runtime, app] = await Promise.all([freePort(), freePort(), freePort()]);
  stack = new ManagedStack({
    dir: STATE,
    controlDatabaseUrl: withDatabase(adminUrl, CONTROL_DATABASE),
    appDatabaseUrl,
    ports: { management, runtime, app },
    runtimeKey: { id: 'studio-e2e', secret: randomBytes(32).toString('hex') },
    pollIntervalSeconds: 1,
    leaseSeconds: 86_400,
    echo: process.env['E2E_VERBOSE'] === '1',
  });
  await stack.prepare();
  // Studio needs only the control plane's web server and the host app: no runtime, no builds.
  await stack.startWeb();

  browser = await chromium.launch();
  owner = await managementSession(MANAGEMENT_USERS.owner);
  broker = await issueBroker('fieldops-studio');
  if (!/^[A-Za-z0-9._~-]{16,}$/.test(broker)) throw new Error('the Console issued no broker token');
  await setStudio('tenant-a', true);

  await stack.startApp({
    EACHFORM_STUDIO_URL: stack.managementUrl,
    EACHFORM_STUDIO_BROKER_TOKEN: broker,
  });
});

afterAll(async () => {
  await browser?.close();
  await stack?.stopAll();
  await closeDb();
});

// --- the gate ----------------------------------------------------------------------------------

describe('M1 Studio: delegated identity and tenant-owned fixture drafts', () => {
  it('a mapped host admin opens Studio without another login, saves and reads back a fixture draft', async () => {
    const { page, requests } = await signIn(browser, USERS.acmeAdmin.email, stack.appUrl);
    const opened = await openStudio(page);
    expect(opened).toMatchObject({ status: 200, body: { tenantId: 'tenant-a', canPublish: true } });
    await page.getByRole('heading', { name: 'Customize FieldOps', level: 1 }).waitFor();
    await page.getByRole('heading', { name: 'Your customizations' }).waitFor();
    // No connection card: tenant, app and environment ids stay out of the admin's way.
    expect(await page.getByText('tenant-a', { exact: true }).count()).toBe(0);
    const { saved, read } = await saveInStudio(page, instanceOf(opened));
    expect(saved).toMatchObject({ status: 201, body: { revision: 1 } });
    expect(read).toEqual({ status: 200, body: saved.body });

    // Drawer mode: the job page's Customize button opens the same Studio over the page, about
    // that page first.
    await page.goto(`/jobs/${JOBS.acmeCommercialHigh.id}`);
    const launcher = page.getByRole('button', { name: 'Customize' });
    await launcher.click();
    const drawer = page.getByRole('dialog', { name: 'Customize FieldOps' });
    await drawer.getByRole('heading', { name: 'This job page', exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await drawer.waitFor({ state: 'hidden' });
    expect(await page.evaluate("document.activeElement?.getAttribute('data-testid')")).toBe(
      'studio-launcher',
    );
    // The browser only ever talks to the host; the broker and session tokens stay server-side.
    const management = new URL(stack.managementUrl).host;
    expect(requests.filter((url) => new URL(url).host === management)).toEqual([]);
    expect(await page.content()).not.toContain(broker);
    await page.context().close();
  });

  it('the fixture save is idempotent per tenant and invisible to the other tenant (indistinguishable not-found)', async () => {
    const acme = await sessionCookie(USERS.acmeAdmin.email);
    const birch = await sessionCookie(USERS.birchAdmin.email);

    // Saved in the browser above: a retry returns the same draft (200, not a second one).
    const again = await relay('POST', 'drafts', acme);
    expect(again.status).toBe(200);
    acmeDraft = draftOf(again.body);
    expect(acmeDraft).toMatchObject({
      revision: 1,
      sourceDigest: expect.stringMatching(/^sha256:/),
    });
    const read = await relay('GET', `drafts/${acmeDraft.draftId}`, acme);
    expect(read).toMatchObject({ status: 200, body: acmeDraft });

    // Birch is mapped but not opted in yet.
    expect(await relay('GET', 'capabilities', birch)).toMatchObject({
      status: 403,
      body: { code: 'studio_not_enabled' },
    });
    await setStudio('tenant-b', true);
    expect(await relay('GET', 'capabilities', birch)).toMatchObject({
      status: 200,
      body: { tenantId: 'tenant-b', actorId: USERS.birchAdmin.id, appId: APP },
    });
    const birchSaved = await relay('POST', 'drafts', birch);
    expect(birchSaved.status).toBe(201);
    birchDraft = draftOf(birchSaved.body);
    for (const key of ['featureId', 'draftId', 'slug', 'sourceDigest'] as const) {
      expect(birchDraft[key]).not.toBe(acmeDraft[key]);
    }

    // Through the relay: Acme's IDs and a random ID give the same answer to Birch.
    const unknown = await relay('GET', `drafts/${randomUUID()}`, birch);
    expect(unknown).toMatchObject({ status: 404, body: { code: 'not_found' } });
    for (const id of [acmeDraft.draftId, acmeDraft.featureId]) {
      // oxlint-disable-next-line no-await-in-loop -- a couple of requests
      const probe = await relay('GET', `drafts/${id}`, birch);
      expect({ status: probe.status, text: probe.text }).toEqual({
        status: unknown.status,
        text: unknown.text,
      });
    }
    // Acme still reads its own draft, not Birch's.
    expect((await relay('GET', `drafts/${birchDraft.draftId}`, acme)).status).toBe(404);
  });

  it('the control plane binds tenant scope before any lookup: known IDs, builds and bytes look like unknown ones', async () => {
    const unknownId = randomUUID();
    const notFound = await controlPlane('GET', `drafts/${unknownId}`, await session('tenant-b'));
    expect(notFound.status).toBe(404);
    for (const id of [acmeDraft.draftId, acmeDraft.featureId]) {
      // oxlint-disable-next-line no-await-in-loop -- one fresh session per request
      const probe = await controlPlane('GET', `drafts/${id}`, await session('tenant-b'));
      expect({ status: probe.status, text: probe.text }).toEqual({
        status: notFound.status,
        text: notFound.text,
      });
    }
    // M1 has no Studio build or report surface: a known draft ID gets the router's not-found.
    for (const path of [`builds/${acmeDraft.draftId}`, `drafts/${acmeDraft.draftId}/report`]) {
      // oxlint-disable-next-line no-await-in-loop -- a couple of requests
      expect((await controlPlane('GET', path, await session('tenant-b'))).status).toBe(404);
    }

    // Provider and runtime paths refuse the tenant-owned feature and its source bytes.
    const provider = `/api/v1/apps/${APP}/features/${acmeDraft.slug}`;
    const build = await call('POST', `${provider}/drafts/1/builds`, {
      base: stack.managementUrl,
      token: stack.seeded.tokens.engineer,
      body: { environment: ENVIRONMENT },
    });
    expect(build.status).toBe(404);
    const runtimeToken = readFileSync(stack.seeded.tokenFiles.runtime, 'utf8').trim();
    const blob = await call('GET', `/api/v1/runtime/blobs/${acmeDraft.sourceDigest}`, {
      base: stack.managementUrl,
      token: runtimeToken,
    });
    expect(blob.status).toBe(404);
  });

  it('sessions are one-time, nonces cannot be replayed and unused sessions expire', async () => {
    const nonce = randomUUID();
    const first = await exchange(broker, 'tenant-a', nonce);
    expect(first.status).toBe(201);
    expect((await exchange(broker, 'tenant-a', nonce)).status).toBe(409);
    const token = tokenOf(first.body);
    expect(await controlPlane('GET', 'capabilities', token)).toMatchObject({
      status: 200,
      body: { tenantId: 'tenant-a', actorId: 'e2e-admin' },
    });
    expect((await controlPlane('GET', 'capabilities', token)).status).toBe(401);

    // Provider API tokens and a Studio session cannot open a Studio session.
    for (const other of [stack.seeded.tokens.engineer, stack.seeded.tokens.publisher]) {
      // oxlint-disable-next-line no-await-in-loop -- two tokens
      expect((await exchange(other, 'tenant-a')).status).toBe(403);
    }
    expect((await exchange(await session('tenant-a'), 'tenant-a')).status).toBe(401);
    // An unmapped tenant and a non-admin role are refused.
    expect((await exchange(broker, 'tenant-unknown')).status).toBe(403);
    const member = await controlPlane('POST', 'sessions', broker, {
      tenantExternalId: 'tenant-a',
      actorId: 'e2e-member',
      role: 'member',
      audience: 'studio',
      nonce: randomUUID(),
    });
    expect(member.status).toBe(403);

    // Real time, not a travelled clock: an unused session is dead once the wall clock passes its
    // expiry. Wait on the wall clock (what management compares), not a monotonic sleep: on WSL2
    // the wall clock is stepped back by ~1 s every ~30 s, so 62 monotonic seconds can be fewer
    // than 60 wall-clock seconds. Load only makes the wait longer (docs/testing.md).
    const issued = await exchange(broker, 'tenant-a');
    expect(issued.status).toBe(201);
    const unused = tokenOf(issued.body);
    const expiresAt = expiryOf(issued.body);
    // At most the lifetime (plus one clock step); load only makes the remainder smaller.
    expect(expiresAt - Date.now()).toBeLessThanOrEqual((SESSION_SECONDS + 2) * 1000);
    while (Date.now() <= expiresAt + 1000) {
      // oxlint-disable-next-line no-await-in-loop -- waiting for the wall clock
      await sleep(500);
    }
    expect((await controlPlane('GET', 'capabilities', unused)).status).toBe(401);
  });

  it('the host relay refuses API tokens, wrong origins, missing CSRF and non-admins; downgrade and logout cut off the next request', async () => {
    const acme = await sessionCookie(USERS.acmeAdmin.email);
    expect((await relay('GET', 'capabilities', acme)).status).toBe(200);

    const forbidden = { status: 403, body: { code: 'forbidden' } };
    const bearer = `Bearer ${USERS.acmeAdmin.apiToken}`;
    // A host API token, alone or alongside the session, never bootstraps Studio.
    expect(await relay('GET', 'capabilities', '', { authorization: bearer })).toMatchObject(
      forbidden,
    );
    expect(await relay('POST', 'drafts', acme, { authorization: bearer })).toMatchObject(forbidden);
    // Exact origin, same-site fetch metadata and the CSRF header.
    expect(await relay('POST', 'drafts', acme, { origin: 'http://evil.test' })).toMatchObject(
      forbidden,
    );
    expect(await relay('POST', 'drafts', acme, { origin: '' })).toMatchObject(forbidden);
    expect(
      await relay('GET', 'capabilities', acme, { 'sec-fetch-site': 'cross-site' }),
    ).toMatchObject(forbidden);
    expect(await relay('GET', 'capabilities', acme, { [CSRF]: '' })).toMatchObject(forbidden);
    // Only the allowlisted operations; no query strings or bodies.
    expect((await relay('GET', 'me', acme)).status).toBe(404);
    expect((await relay('GET', 'capabilities?tenantId=tenant-b', acme)).status).toBe(400);

    // A supervisor is a host member, not a Studio author.
    const supervisor = await sessionCookie(USERS.acmeSupervisor.email);
    expect(await relay('GET', 'capabilities', supervisor)).toMatchObject({
      status: 403,
      body: { code: 'studio_author_required' },
    });

    // Host role downgrade: the same cookie loses Studio on its next request, and regains it.
    try {
      await setHostRole(USERS.acmeAdmin.id, 'technician');
      expect(await relay('POST', 'drafts', acme)).toMatchObject({
        status: 403,
        body: { code: 'studio_author_required' },
      });
    } finally {
      await setHostRole(USERS.acmeAdmin.id, 'admin');
    }
    expect((await relay('GET', 'capabilities', acme)).status).toBe(200);

    // Provider disables the tenant: refused at the next exchange.
    await setStudio('tenant-a', false);
    expect(await relay('GET', 'capabilities', acme)).toMatchObject({
      status: 403,
      body: { code: 'studio_not_enabled' },
    });
    await setStudio('tenant-a', true);
    expect((await relay('GET', 'capabilities', acme)).status).toBe(200);

    // Host logout.
    await deleteSession(getDb(), acme.slice(acme.indexOf('=') + 1));
    expect(await relay('GET', 'capabilities', acme)).toMatchObject({
      status: 403,
      body: { code: 'studio_author_required' },
    });
  });

  it('switching organizations in one host session moves Studio with it; drafts, cached IDs and an open tab never cross over', async () => {
    // Cass Consultant: admin at Acme (signs in there) and Birch, supervisor at Cedar. Cedar is
    // mapped and opted in too, so its refusal can only be the host role.
    await mapTenant('tenant-c', TENANTS.cedar.name);
    await setStudio('tenant-c', true);
    const consultant = USERS.consultant;
    const { page, requests } = await signIn(browser, consultant.email, stack.appUrl);
    const unknownId = randomUUID();

    // Acme: the workspace connects as Acme and saves and reads Acme's (idempotent) fixture draft.
    const atAcme = await openStudio(page);
    expect(atAcme).toMatchObject({
      status: 200,
      body: { tenantId: 'tenant-a', actorId: consultant.id },
    });
    expect(await saveInStudio(page, instanceOf(atAcme))).toEqual({
      saved: { status: 200, body: acmeDraft },
      read: { status: 200, body: acmeDraft },
    });
    // A second tab of the same browser session, left open on Studio under Acme.
    const stale = await page.context().newPage();
    const staleOpened = await openStudio(stale);
    expect(staleOpened).toMatchObject({ status: 200, body: { tenantId: 'tenant-a' } });
    await stale.getByRole('heading', { name: 'Your customizations' }).waitFor();

    // Switch the session to Birch in the first tab.
    await switchOrganization(page, TENANTS.birch.name);
    const unknown = await fromPage(page, 'GET', `drafts/${unknownId}`);
    expect(unknown).toMatchObject({ status: 404 });
    for (const id of [acmeDraft.draftId, acmeDraft.featureId]) {
      // oxlint-disable-next-line no-await-in-loop -- two IDs
      expect(await fromPage(page, 'GET', `drafts/${id}`)).toEqual(unknown);
    }
    // Spoofed tenant hints in headers change nothing: the session decides.
    const spoofed = await fromPage(page, 'GET', 'capabilities', {
      'x-eachform-tenant': 'tenant-a',
      'x-tenant-id': 'tenant-a',
    });
    expect(spoofed.status).toBe(200);
    expect(JSON.parse(spoofed.text)).toMatchObject({
      tenantId: 'tenant-b',
      actorId: consultant.id,
    });

    // The tab still showing Acme's Studio: coming back to it, Studio looks again and is refused,
    // and replaces everything with one state; a save bound to Acme must not land in Birch; and
    // the draft ID it had is gone like an unknown one.
    const refreshed = stale.waitForResponse((r) => r.url().endsWith(`${RELAY}/features`));
    // What the browser does when the person comes back to the tab.
    await stale.evaluate("window.dispatchEvent(new Event('focus'))");
    expect(await answer(refreshed)).toEqual({
      status: 409,
      body: { code: 'studio_context_changed' },
    });
    await stale.getByRole('heading', { name: 'Your organization changed' }).waitFor();
    expect(await stale.getByRole('heading', { name: 'Your customizations' }).count()).toBe(0);
    const staleSave = await fromPage(stale, 'POST', 'drafts', {
      [INSTANCE]: instanceOf(staleOpened),
    });
    expect({ status: staleSave.status, body: JSON.parse(staleSave.text) }).toEqual({
      status: 409,
      body: { code: 'studio_context_changed' },
    });
    expect(await fromPage(stale, 'GET', `drafts/${acmeDraft.draftId}`)).toEqual(unknown);
    // Reloading follows the session: that tab is now Birch's workspace.
    const reloaded = stale.waitForResponse((r) => r.url().endsWith(`${RELAY}/capabilities`));
    await stale.getByRole('button', { name: 'Reload Studio' }).click();
    expect(await answer(reloaded)).toMatchObject({ status: 200, body: { tenantId: 'tenant-b' } });
    await stale.close();

    // Birch: Birch's own draft, not Acme's.
    const atBirch = await openStudio(page);
    expect(atBirch).toMatchObject({
      status: 200,
      body: { tenantId: 'tenant-b', actorId: consultant.id },
    });
    expect(await saveInStudio(page, instanceOf(atBirch))).toEqual({
      saved: { status: 200, body: birchDraft },
      read: { status: 200, body: birchDraft },
    });

    // Back to Acme: Acme's draft again, and Birch's is gone.
    await switchOrganization(page, TENANTS.acme.name);
    expect(await openStudio(page)).toMatchObject({ status: 200, body: { tenantId: 'tenant-a' } });
    const acmeRead = await fromPage(page, 'GET', `drafts/${acmeDraft.draftId}`);
    expect({ status: acmeRead.status, body: JSON.parse(acmeRead.text) }).toEqual({
      status: 200,
      body: acmeDraft,
    });
    for (const id of [birchDraft.draftId, birchDraft.featureId]) {
      // oxlint-disable-next-line no-await-in-loop -- two IDs
      expect(await fromPage(page, 'GET', `drafts/${id}`)).toEqual(unknown);
    }

    // Cedar, where Cass is a supervisor: no Studio link, launcher or page, and the relay refuses
    // before any lookup, for a known draft ID too.
    await switchOrganization(page, TENANTS.cedar.name);
    expect(await page.getByRole('link', { name: 'Customize' }).count()).toBe(0);
    expect(await page.getByRole('button', { name: 'Customize' }).count()).toBe(0);
    expect((await page.goto(STUDIO_PAGE))?.status()).toBe(404);
    const authorRequired = {
      status: 403,
      text: JSON.stringify({ code: 'studio_author_required' }),
    };
    expect(await fromPage(page, 'GET', 'capabilities')).toEqual(authorRequired);
    expect(await fromPage(page, 'GET', `drafts/${acmeDraft.draftId}`)).toEqual(authorRequired);
    expect(await fromPage(page, 'POST', 'drafts')).toEqual(authorRequired);

    // Birch with Studio turned off by the provider (mapped, not enabled): refused at the exchange.
    await page.goto('/jobs');
    await switchOrganization(page, TENANTS.birch.name);
    const notEnabled = { status: 403, text: JSON.stringify({ code: 'studio_not_enabled' }) };
    await setStudio('tenant-b', false);
    try {
      expect(await openStudio(page)).toEqual({
        status: 403,
        body: { code: 'studio_not_enabled' },
      });
      await page.getByRole('heading', { name: 'Studio isn’t on for your organization' }).waitFor();
      expect(await fromPage(page, 'GET', `drafts/${birchDraft.draftId}`)).toEqual(notEnabled);
      expect(await fromPage(page, 'POST', 'drafts')).toEqual(notEnabled);
    } finally {
      await setStudio('tenant-b', true);
    }

    // Acme was never affected.
    await switchOrganization(page, TENANTS.acme.name);
    expect(await openStudio(page)).toMatchObject({ status: 200, body: { tenantId: 'tenant-a' } });

    const management = new URL(stack.managementUrl).host;
    expect(requests.filter((url) => new URL(url).host === management)).toEqual([]);
    await page.context().close();
  });

  it('revoking the broker in the Console cuts off the relay and direct exchange', async () => {
    const acme = await sessionCookie(USERS.acmeAdmin.email);
    expect((await relay('GET', 'capabilities', acme)).status).toBe(200);
    const pending = await session('tenant-a');

    await revokeBroker('fieldops-studio');

    expect(await relay('GET', 'capabilities', acme)).toMatchObject({
      status: 503,
      body: { code: 'studio_unavailable' },
    });
    expect((await exchange(broker, 'tenant-a')).status).toBe(401);
    // A session issued before the revocation is dead too.
    expect((await controlPlane('GET', 'capabilities', pending)).status).toBe(401);
  });
});
