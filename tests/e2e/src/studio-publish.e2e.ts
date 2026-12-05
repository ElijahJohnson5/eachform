// M3 slice 3 (ADR-0020): Studio preview, exact publication and compatible rollback, end to end.
// A FieldOps tenant admin opens Studio from the host session, previews a revision the provider
// offered (the production page renderer over pinned synthetic data, with allowed and blocked
// examples), reviews what changes, and asks for it for the admin's own organization; the provider
// publisher approves exactly that artifact and binding with the CLI; Studio shows it deploying and
// then active once the runtime runs it. The admin then restores the earlier revision (a new
// managed deployment, records kept and editable), publishes 2.0.0, which stores equipment in a
// newer layout, and is refused a rollback past it. Another tenant can neither see nor act on any
// of it; a stale approval is refused; a refused request says why.
//
// Everything is real: management (signing, queue, scheduler), the build worker, the runtime in
// managed mode (no kill switch), the built reference app with its Studio relay, Postgres, S3 and
// Chromium. The browser only ever talks to the app. Own control database, no guard
// infrastructure (like slices 1 and 2).
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { actionAudit, call, JOBS, sessionCookie, storedRecords, USERS } from './harness.ts';
import { signIn } from './pages.ts';
import { approveWaiting } from './reviews.ts';
import {
  activateContract,
  APP_ENV,
  approve,
  brokerToken,
  buildRevision,
  eachform,
  FEATURE,
  generation,
  installBaseline,
  latestRequest,
  nextGeneration,
  offer,
  prop,
  type Revision,
  stack,
  startStack,
  stopStack,
} from './studio-publish/stack.ts';
import {
  customization,
  goHome,
  openHistory,
  openStudio as openStudioPage,
  restore,
  runsVersion,
} from './studio-ui.ts';

const JOB = JOBS.acmeCommercialHigh;
const RELAY = '/api/eachform/studio';

let browser: Browser;
const revisions: Partial<Record<'1.0.0' | '1.1.0' | '2.0.0', Revision>> = {};
const offers: Record<string, string> = {};
let recordId = '';
let acmeRequest = '';
let acmeBinding = '';

function revision(version: '1.0.0' | '1.1.0' | '2.0.0'): Revision {
  const found = revisions[version];
  if (!found) throw new Error(`revision ${version} was not built`);
  return found;
}

function browserHeaders(cookie: string): Record<string, string> {
  return {
    cookie,
    origin: stack().appUrl,
    'sec-fetch-site': 'same-origin',
    'x-eachform-request': '1',
  };
}

/** A browser-shaped request to the app's Studio relay. */
function relay(cookie: string, method: 'GET' | 'POST', operation: string, body?: unknown) {
  return call(method, `${RELAY}/${operation}`, {
    base: stack().appUrl,
    headers: browserHeaders(cookie),
    ...(body === undefined ? {} : { body }),
  });
}

function pageSubmit(cookie: string, body: Record<string, unknown>) {
  return call('POST', '/api/eachform/page-submit', {
    base: stack().appUrl,
    body: {
      surface: 'custom.page',
      feature: FEATURE,
      idempotencyKey: crypto.randomUUID().replaceAll('-', ''),
      ...body,
    },
    headers: browserHeaders(cookie),
  });
}

function pageRequest(cookie: string, slug: string, pageContext: Record<string, string>) {
  return call('POST', '/api/eachform/pages', {
    base: stack().appUrl,
    body: { surface: 'custom.page', slug, pageContext },
    headers: browserHeaders(cookie),
  });
}

/** The installed artifact for tenant A, per the control plane. */
async function installedArtifact(): Promise<unknown> {
  const listed = await eachform('publisher', 'installations', 'list', ...APP_ENV);
  const installations = prop(listed, 'installations');
  const found = Array.isArray(installations)
    ? installations.find((item) => prop(item, 'tenant') === 'tenant-a')
    : undefined;
  return prop(found, 'artifact');
}

/** Opens Studio as tenant A's admin. */
async function openStudio(): Promise<Page> {
  const { page } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl);
  await openStudioPage(page);
  await customization(page, FEATURE).waitFor();
  return page;
}

/** Waits until Home shows the feature's newest request in `state`. */
async function newestPublication(page: Page, state: string): Promise<void> {
  await goHome(page);
  await customization(page, FEATURE)
    .getByTestId('studio-status')
    .and(page.locator(`[data-state="${state}"]`))
    .waitFor({ timeout: 180_000 });
}

/** Opens the preview of a version FieldOps offers (from the feature's History). */
async function previewOffer(page: Page, version: '1.1.0' | '2.0.0'): Promise<void> {
  await openHistory(page, FEATURE);
  await page.getByRole('button', { name: `Preview ${version}` }).click();
  await page.getByRole('heading', { name: `Equipment management ${version}` }).waitFor();
}

/** Previews `version` in Studio and publishes it (the provider reviews it). */
async function previewAndRequest(page: Page, version: '1.1.0' | '2.0.0'): Promise<void> {
  await previewOffer(page, version);
  await page.getByRole('button', { name: `Publish version ${version}` }).click();
  await newestPublication(page, 'awaiting_approval');
}

beforeAll(async () => {
  browser = await chromium.launch();
  await startStack(browser);
  await activateContract();
  revisions['1.0.0'] = await buildRevision('1.0.0');
  revisions['1.1.0'] = await buildRevision('1.1.0');
  revisions['2.0.0'] = await buildRevision('2.0.0');
  const before = await generation();
  await installBaseline(revision('1.0.0'), 'tenant-a');
  await nextGeneration(before);
  for (const version of ['1.1.0', '2.0.0'] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one offer at a time
    offers[version] = String((await offer(revision(version)))['id']);
  }
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
});

describe('M3 slice 3: Studio preview, exact publication and compatible rollback', () => {
  it('builds three revisions with the plan digests and installs 1.0.0; a supervisor saves a record', async () => {
    for (const version of ['1.0.0', '1.1.0', '2.0.0'] as const) {
      expect(revision(version).planManifest).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
    expect(await installedArtifact()).toBe(revision('1.0.0').artifact);
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    const created = await pageSubmit(cookie, {
      slug: 'job-equipment',
      pageId: 'job-equipment',
      pageContext: { jobId: JOB.id },
      formId: 'add',
      values: { name: 'Torque wrench', serial: 'TW-1042', status: 'needs_attention', notes: '' },
    });
    expect(created.status).toBe(200);
    const [stored] = await storedRecords();
    recordId = stored?.id ?? '';
    expect(recordId).not.toBe('');
  });

  it('previews 1.1.0 on synthetic data, with allowed and blocked examples, and changes nothing', async () => {
    const records = await storedRecords();
    const audit = await actionAudit();
    const before = await generation();
    const page = await openStudio();
    await previewOffer(page, '1.1.0');
    const preview = page.getByTestId('preview-page');
    // It opens on the page the revision changes.
    await preview.getByText('Sample inverter', { exact: true }).waitFor();
    expect(await preview.getByText('Torque wrench').count()).toBe(0);
    await page.getByRole('button', { name: 'Job equipment' }).click();

    // Allowed: the supervisor adds equipment, in the preview copy only.
    await preview.getByLabel('Name').fill('Preview drill');
    await preview.getByLabel('Serial number').fill('PD-0001');
    await preview.getByLabel('Status').selectOption('ok');
    await preview.getByRole('button', { name: 'Add equipment' }).click();
    await preview.getByText('Preview drill', { exact: true }).waitFor();
    await page
      .getByText('Would add equipment record “Preview drill”. Only in this preview.')
      .waitFor();
    await page.getByRole('button', { name: 'Equipment to service' }).click();
    await preview.getByText('Sample inverter', { exact: true }).waitFor();

    // Blocked: a technician (the page audience) and someone in another organization.
    await page.getByLabel('A technician at your organization').check();
    await page
      .getByTestId('preview-blocked')
      .getByText(/is for supervisor and admin users/)
      .waitFor();
    await page.getByLabel('A supervisor at another organization').check();
    await page
      .getByTestId('preview-blocked')
      .getByText(/sees nothing of yours/)
      .waitFor();

    // The review: product language, and who decides access.
    await page
      .getByText('Renames the page “Equipment needing attention” to “Equipment to service”.')
      .waitFor();
    await page
      .getByText('Final access is decided by FieldOps on every request.', { exact: true })
      .waitFor();

    // Isolation: no host record, action audit, installation or generation changed.
    expect(await storedRecords()).toEqual(records);
    expect(await actionAudit()).toEqual(audit);
    expect(await installedArtifact()).toBe(revision('1.0.0').artifact);
    expect(await generation()).toBe(before);
    const listed = await eachform('publisher', 'publication', 'list', ...APP_ENV);
    expect(prop(listed, 'requests')).toEqual([]);
    await page.context().close();
  });

  it('requests 1.1.0; a wrong digest and a stale approval are refused', async () => {
    const page = await openStudio();
    await previewAndRequest(page, '1.1.0');
    const request = await latestRequest('tenant-a');
    acmeRequest = String(request['id']);
    acmeBinding = String(request['bindingDigest']);
    expect(request['artifactDigest']).toBe(revision('1.1.0').artifact);
    expect(prop(request, 'binding', 'manifest')).toBe(revision('1.1.0').planManifest);

    const mismatch = await approve(acmeRequest, revision('2.0.0').artifact, acmeBinding);
    expect(mismatch.code).toBe(1);
    expect(mismatch.stderr).toContain('refused: The digests do not match this request.');

    // The provider turns the installed revision off: what the tenant reviewed changed.
    await eachform(
      'publisher',
      'disable',
      'tenant-a',
      FEATURE,
      ...APP_ENV,
      '--reason',
      'Maintenance window',
    );
    const stale = await approve(acmeRequest, revision('1.1.0').artifact, acmeBinding);
    expect(stale.code).toBe(1);
    expect(stale.stderr).toContain(
      'refused: This request is out of date and cannot be approved. Changed since the request: base.',
    );
    await installBaseline(revision('1.0.0'), 'tenant-a');
    await page.reload();
    await newestPublication(page, 'stale');
    await openHistory(page, FEATURE);
    await page
      .getByTestId('publication')
      .and(page.locator('[data-state="stale"]'))
      .getByText('Something changed after you asked to publish. Publish again.')
      .waitFor();
    await page.context().close();
  });

  it('the publisher approves the exact request; Studio shows it active once the runtime runs it', async () => {
    const page = await openStudio();
    await previewAndRequest(page, '1.1.0');
    const request = await latestRequest('tenant-a');
    acmeRequest = String(request['id']);
    acmeBinding = String(request['bindingDigest']);
    const approved = await approve(acmeRequest, revision('1.1.0').artifact, acmeBinding);
    expect({ code: approved.code, stderr: approved.stderr }).toMatchObject({ code: 0 });
    await newestPublication(page, 'active');
    await runsVersion(page, FEATURE, /^Version 1\.1\.0, from FieldOps/);
    await page.context().close();

    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor
      .getByRole('navigation')
      .first()
      .getByRole('link', { name: 'Equipment to service' })
      .waitFor();
    await supervisor.goto(`/custom/job-equipment?jobId=${JOB.id}`);
    // The page can show the serial more than once (the list and the record): one is enough.
    await supervisor.getByText('TW-1042', { exact: true }).first().waitFor();
    await supervisor.context().close();
  });

  it('restores 1.0.0 as a new deployment; the record stays readable and editable', async () => {
    const page = await openStudio();
    const dialog = await restore(page, FEATURE, '1.0.0');
    await dialog.waitFor({ state: 'hidden' });
    // A restore has no exception from the publish policy (Review everything here, ADR-0027).
    await newestPublication(page, 'awaiting_approval');
    await approveWaiting(eachform, APP_ENV, 'tenant-a');
    await newestPublication(page, 'active');
    await runsVersion(page, FEATURE, /^Version 1\.0\.0, from FieldOps/);
    await page.context().close();
    expect(await installedArtifact()).toBe(revision('1.0.0').artifact);

    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    const listed = await pageRequest(cookie, 'job-equipment', { jobId: JOB.id });
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).toContain(recordId);
    const edited = await pageSubmit(cookie, {
      slug: 'equipment-edit',
      pageId: 'equipment-edit',
      pageContext: { recordId },
      formId: 'item',
      values: { name: 'Torque wrench', serial: 'TW-1042', status: 'ok', notes: 'Calibrated' },
      expectedVersion: 1,
    });
    expect(edited.status).toBe(200);
  });

  it('publishes 2.0.0, then refuses a rollback past its newer storage layout', async () => {
    const page = await openStudio();
    await previewOffer(page, '2.0.0');
    await page.getByText(/Adds “location” to equipment records \(layout 2\)/).waitFor();
    await page.getByRole('button', { name: 'Publish version 2.0.0' }).click();
    await newestPublication(page, 'awaiting_approval');
    const request = await latestRequest('tenant-a');
    const approved = await approve(
      String(request['id']),
      revision('2.0.0').artifact,
      String(request['bindingDigest']),
    );
    expect({ code: approved.code, stderr: approved.stderr }).toMatchObject({ code: 0 });
    await newestPublication(page, 'active');

    const before = await generation();
    const dialog = await restore(page, FEATURE, '1.0.0');
    const refusal = dialog.getByTestId('studio-problem');
    await refusal.waitFor();
    expect(await refusal.textContent()).toBe(
      "Revision 1.0.0 cannot be restored: 'equipment' records may have been saved by revision 2.0.0 in a newer layout that revision 1.0.0 cannot keep. Your records are unchanged and the current revision keeps running.",
    );
    await page.context().close();
    expect(await installedArtifact()).toBe(revision('2.0.0').artifact);
    expect(await generation()).toBe(before);
  });

  it('another tenant can neither see nor act on tenant A’s publication, even with known ids', async () => {
    const birch = await sessionCookie(USERS.birchAdmin.email);
    const status = await relay(birch, 'GET', `publications/${acmeRequest}`);
    expect(status).toMatchObject({ status: 404, body: { code: 'not_found' } });
    const ask = await relay(birch, 'POST', `offers/${offers['1.1.0']}/publication`, {
      bindingDigest: acmeBinding,
    });
    expect(ask.status).toBe(409);
    expect(prop(ask.body, 'code')).toBe('stale_revision');
    const rollback = await relay(birch, 'POST', `features/${FEATURE}/rollback`, {
      targetArtifactDigest: revision('1.0.0').artifact,
      expectedArtifactDigest: revision('2.0.0').artifact,
    });
    expect(rollback).toMatchObject({ status: 404, body: { code: 'not_found' } });
    // No provider operation exists behind the relay.
    expect(
      (await relay(birch, 'POST', `publication-requests/${acmeRequest}/approve`, {})).status,
    ).toBe(404);
    // A Studio session token is not a provider credential.
    const issued = await call('POST', '/api/v1/studio/sessions', {
      base: stack().managementUrl,
      token: brokerToken(),
      body: {
        tenantExternalId: 'tenant-b',
        actorId: 'birch-admin',
        role: 'admin',
        audience: 'studio',
        nonce: crypto.randomUUID(),
      },
    });
    const session = String(prop(issued.body, 'token'));
    const direct = await call(
      'POST',
      `/api/v1/apps/fieldservice/environments/development/publication-requests/${acmeRequest}/approve`,
      {
        base: stack().managementUrl,
        token: session,
        body: { artifactDigest: revision('1.1.0').artifact, bindingDigest: acmeBinding },
      },
    );
    expect(direct.status).toBe(401);
  });

  it('a refused request tells the tenant why and what to do', async () => {
    const birch = await sessionCookie(USERS.birchAdmin.email);
    const preview = await relay(birch, 'GET', `offers/${offers['1.1.0']}/preview`);
    expect(prop(preview.body, 'tenant')).toBe('tenant-b');
    const binding = String(prop(preview.body, 'binding', 'digest'));
    expect(binding).not.toBe(acmeBinding);
    const asked = await relay(birch, 'POST', `offers/${offers['1.1.0']}/publication`, {
      bindingDigest: binding,
    });
    expect(asked.status).toBe(201);
    const request = await latestRequest('tenant-b');
    await eachform(
      'publisher',
      'publication',
      'refuse',
      String(request['id']),
      ...APP_ENV,
      '--reason',
      'Birch stays on the shared release until January.',
    );
    const shown = await relay(birch, 'GET', `publications/${String(request['id'])}`);
    expect(shown.body).toMatchObject({
      state: 'refused',
      reason: 'Birch stays on the shared release until January.',
      nextStep: expect.stringContaining('Your provider refused this publication.'),
    });
  });
});
