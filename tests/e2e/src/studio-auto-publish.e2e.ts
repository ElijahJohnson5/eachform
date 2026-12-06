// E1-b (ADR-0027): the provider's publish policy decides tenant changes, end to end. Under the
// Recommended preset a FieldOps tenant admin's presentation change goes live from Studio with no
// provider action at all; a revision that uses jobs.recordInspection waits for a provider, who
// approves it by request id with `eachform reviews`; a change saved records could not follow is
// refused with the reason and the supported alternative, and nothing is queued. (A guard still
// needs passing evidence and a review under the most permissive preset: the pre-M5 Installation
// Compliance spec runs on Open and asserts that.)
//
// Everything is real: management (signing, queue, scheduler), the build worker, the runtime in
// managed mode, the built reference app with its Studio relay, Postgres, S3 and Chromium, on
// slice 3's stack with its own control database.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { call, sessionCookie, USERS } from './harness.ts';
import { REPO } from './managed/stack.ts';
import { signIn } from './pages.ts';
import { waitingReview } from './reviews.ts';
import {
  APP_ENV,
  buildPlanRevision,
  buildRevision,
  eachform,
  eventually,
  FEATURE,
  FIELDOPS,
  FIXTURES,
  generation,
  installBaseline,
  nextGeneration,
  prop,
  type Revision,
  stack,
  startStack,
  stopStack,
} from './studio-publish/stack.ts';
import {
  customization,
  openHistory,
  openStudio as openStudioPage,
  runsVersion,
} from './studio-ui.ts';

const NAME = 'studio_auto_publish';
const WORK = `${REPO}target/e2e-auto-publish-inputs`;
const CHANGES = `${REPO}protocol/fixtures/change-facts/plans`;
const RELAY = '/api/eachform/studio';

let browser: Browser;
let catalog = '';
let contract = '';
const revisions: Record<string, Revision> = {};
const decided: Record<string, unknown> = {};

function revision(version: string): Revision {
  const found = revisions[version];
  if (!found) throw new Error(`revision ${version} was not built`);
  return found;
}

/** A browser-shaped request to the app's Studio relay as tenant A's admin. */
async function relay(method: 'GET' | 'POST', operation: string, body?: unknown) {
  return call(method, `${RELAY}/${operation}`, {
    base: stack().appUrl,
    headers: {
      cookie: await sessionCookie(USERS.acmeAdmin.email),
      origin: stack().appUrl,
      'sec-fetch-site': 'same-origin',
      'x-eachform-request': '1',
    },
    ...(body === undefined ? {} : { body }),
  });
}

/** One of the change-facts plans (ADR-0027 §6.3 changes to the reference plan) at `version`. */
function changePlan(name: string, version: string): string {
  const plan: unknown = JSON.parse(readFileSync(`${CHANGES}/${name}.plan.json`, 'utf8'));
  const feature = prop(plan, 'feature');
  if (typeof feature !== 'object' || feature === null) throw new Error(`${name} has no feature`);
  Reflect.set(feature, 'version', version);
  // The fixtures pin the catalog and contract they were written against; the changes are
  // additive-safe, so they are built against the ones this run registered (they move as
  // primitives and host resources are added).
  const pins = prop(plan, 'pins');
  if (typeof pins !== 'object' || pins === null) throw new Error(`${name} has no pins`);
  Reflect.set(pins, 'catalog', catalog);
  Reflect.set(pins, 'contract', contract);
  mkdirSync(WORK, { recursive: true });
  const path = `${WORK}/${name}.plan.json`;
  writeFileSync(path, JSON.stringify(plan, null, 2));
  return path;
}

/** The committed preview fixtures with notes on every equipment record (for required notes). */
function fixturesWithNotes(): string {
  const fixtures: unknown = JSON.parse(readFileSync(FIXTURES, 'utf8'));
  const records = prop(fixtures, 'records', 'equipment');
  if (Array.isArray(records)) {
    for (const record of records) {
      const body: unknown = prop(record, 'body');
      if (typeof body === 'object' && body !== null && prop(body, 'notes') === undefined) {
        Reflect.set(body, 'notes', 'Checked.');
      }
    }
  }
  mkdirSync(WORK, { recursive: true });
  const path = `${WORK}/equipment-with-notes.preview.json`;
  writeFileSync(path, JSON.stringify(fixtures, null, 2));
  return path;
}

/** Offers a revision with the registered catalog, as plans pin it. */
async function offer(built: Revision, fixtures = FIXTURES): Promise<string> {
  const offered = await eachform(
    'engineer',
    'studio',
    'offer',
    built.buildId,
    ...APP_ENV,
    '--digest',
    built.artifact,
    '--fixtures',
    fixtures,
    '--catalog-digest',
    catalog,
  );
  return String(offered['id']);
}

/** Tenant A's installed artifact, per the control plane. */
async function installedArtifact(): Promise<unknown> {
  const listed = await eachform('publisher', 'installations', 'list', ...APP_ENV);
  const installations = prop(listed, 'installations');
  const found = Array.isArray(installations)
    ? installations.find((item) => prop(item, 'tenant') === 'tenant-a')
    : undefined;
  return prop(found, 'artifact');
}

/** Waits until Studio's status of publication `id` is `state`; returns it. */
function shown(id: string, state: string): Promise<unknown> {
  return eventually(`publication ${id} ${state}`, async () => {
    const status = await relay('GET', `publications/${id}`);
    return prop(status.body, 'state') === state ? status.body : undefined;
  });
}

async function openStudio(): Promise<Page> {
  const { page } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl);
  await openStudioPage(page);
  await customization(page, FEATURE).waitFor();
  return page;
}

beforeAll(async () => {
  browser = await chromium.launch();
  await startStack(browser, NAME);
  const registered = await eachform(
    'engineer',
    'contracts',
    'push',
    `${FIELDOPS}/contracts/fieldservice.contract.json`,
    ...APP_ENV,
    '--catalog',
    `${FIELDOPS}/contracts/fieldservice.catalog.json`,
  );
  catalog = String(prop(registered, 'catalog', 'digest'));
  contract = String(registered['digest']);
  await eachform('publisher', 'contracts', 'activate', contract, ...APP_ENV);
  await nextGeneration(0);
  revisions['1.0.0'] = await buildRevision('1.0.0');
  revisions['1.1.0'] = await buildRevision('1.1.0');
  revisions['1.2.0'] = await buildPlanRevision('1.2.0', changePlan('record-inspection', '1.2.0'));
  revisions['1.3.0'] = await buildPlanRevision('1.3.0', changePlan('required-notes', '1.3.0'));
  const before = await generation();
  await installBaseline(revision('1.0.0'), 'tenant-a');
  await nextGeneration(before);
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
  process.stdout.write(`\nE1-b decisions: ${JSON.stringify(decided, null, 2)}\n`);
});

describe('E1-b: publish policy and auto-publish', () => {
  it('starts on Review everything and switches to Recommended', async () => {
    const before = await eachform('publisher', 'policy', 'show', ...APP_ENV);
    expect(prop(before, 'policy', 'preset')).toBe('review-everything');
    const set = await eachform('publisher', 'policy', 'preset', 'recommended', ...APP_ENV);
    expect(set).toMatchObject({ preset: 'recommended' });
    const after = await eachform('publisher', 'policy', 'show', ...APP_ENV);
    expect(prop(after, 'policy', 'default')).toBe('review');
    expect(prop(after, 'systemActor')).toBe(`policy:${String(prop(after, 'digest'))}`);
  });

  it('a presentation change goes live from Studio with no provider action', async () => {
    const offered = await offer(revision('1.1.0'));
    const preview = await relay('GET', `offers/${offered}/preview`);
    expect(prop(preview.body, 'decision', 'outcome')).toBe('permit');

    const page = await openStudio();
    await openHistory(page, FEATURE);
    await page.getByRole('button', { name: 'Preview 1.1.0' }).click();
    await page.getByRole('heading', { name: 'Equipment management 1.1.0' }).waitFor();
    // Studio says what the policy predicts before the admin publishes.
    await page
      .getByTestId('policy-outlook')
      .and(page.locator('[data-outcome="permit"]'))
      .getByText('FieldOps’s rules let this change go live right away.')
      .waitFor();
    await page.getByRole('button', { name: 'Publish version 1.1.0' }).click();
    await runsVersion(page, FEATURE, /^Version 1\.1\.0, from FieldOps/, { timeout: 180_000 });
    await page.context().close();

    expect(await installedArtifact()).toBe(revision('1.1.0').artifact);
    const queue = await eachform('publisher', 'reviews', 'list', ...APP_ENV);
    expect(prop(queue, 'reviews')).toEqual([]);
    const listed = await eachform('publisher', 'publication', 'list', ...APP_ENV);
    const requests = prop(listed, 'requests');
    const request: unknown = Array.isArray(requests) ? requests[0] : undefined;
    expect(request).toMatchObject({
      state: 'approved',
      decision: { outcome: 'permit', decidedBy: 'policy' },
    });
    expect(prop(request, 'decision', 'rules')).toContain('presentation');
    decided['presentation'] = prop(request, 'decision');
  });

  it('a revision using jobs.recordInspection waits; the provider approves it by id', async () => {
    const offered = await offer(revision('1.2.0'));
    const preview = await relay('GET', `offers/${offered}/preview`);
    expect(prop(preview.body, 'decision', 'outcome')).toBe('review');
    const asked = await relay('POST', `offers/${offered}/publication`, {
      bindingDigest: prop(preview.body, 'binding', 'digest'),
    });
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({
      state: 'awaiting_approval',
      decision: { outcome: 'review' },
    });
    // Tenants read what the action does, not its id (the Console keeps the id).
    expect(JSON.stringify(prop(asked.body, 'decision', 'reasons'))).toContain(
      'Uses the action “Records an installation inspection',
    );
    const id = String(prop(asked.body, 'id'));
    decided['recordInspection'] = prop(asked.body, 'decision');

    const review = await waitingReview(eachform, APP_ENV, 'tenant-a', 'publish');
    expect(review).toMatchObject({ id, artifactDigest: revision('1.2.0').artifact });
    const before = await generation();
    const approved = await eachform('publisher', 'reviews', 'approve', id, ...APP_ENV, '--yes');
    expect(approved).toMatchObject({ id, state: 'approved' });
    await nextGeneration(before);
    await shown(id, 'active');
    expect(await installedArtifact()).toBe(revision('1.2.0').artifact);
  });

  it('a change saved records could not follow is denied with the reason; nothing is queued', async () => {
    const offered = await offer(revision('1.3.0'), fixturesWithNotes());
    const preview = await relay('GET', `offers/${offered}/preview`);
    expect(prop(preview.body, 'decision', 'outcome')).toBe('deny');
    expect(prop(preview.body, 'decision', 'alternatives')).toEqual([
      'Make notes optional, or remove it.',
    ]);
    const before = await generation();
    // Studio has nothing to bind; a client asking anyway is refused by the control plane.
    const asked = await relay('POST', `offers/${offered}/publication`, {
      bindingDigest: `sha256:${'0'.repeat(64)}`,
    });
    expect(asked.status).toBe(409);
    expect(prop(asked.body, 'code')).toBe('policy_denied');
    expect(JSON.stringify(asked.body)).toContain('saved records could not follow the change');
    decided['required notes'] = asked.body;
    const queue = await eachform('publisher', 'reviews', 'list', ...APP_ENV);
    expect(prop(queue, 'reviews')).toEqual([]);
    expect(await installedArtifact()).toBe(revision('1.2.0').artifact);
    expect(await generation()).toBe(before);
  });
});
