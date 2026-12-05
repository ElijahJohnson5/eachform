// M4 slice 2 (ADR-0024): publishing a Studio-chat draft, end to end. Tenant A's admin writes an
// Equipment Management change with Studio (scripted adapter), builds exactly that saved draft for
// review (a build scoped to tenant A), reviews the tested build and asks for it; the old revision
// stays live while the provider decides. Duplicate requests return what exists; a policy change,
// a changed installation and a refined draft each make the approval stale, naming what changed.
// The provider approves the refined draft's build with the CLI, Studio shows it active once the
// runtime runs it, and the digests line up from the plan to the runtime's cache. Another tenant
// sees nothing of it, a Studio session cannot approve or install, the admin restores 1.0.0 with
// the record intact, a draft the provider's sample data rejects fails with its reason, and a
// draft with a new storage layout, once published, cannot be rolled back past.
//
// Real stack: management (own control database), build worker, runtime in managed mode, the
// built reference app with its Studio relay and scripted authoring, Postgres, S3 and Chromium.
// Studio runs its single-shot fallback here (ADR-0029), the one path that can still save a draft
// the build then rejects: the tool loop refuses a required field on published records before
// any build. The other Studio suites run the tool loop.
import { createHash } from 'node:crypto';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { call, sessionCookie, storedRecords, USERS } from './harness.ts';
import { signIn } from './pages.ts';
import { approveWaiting } from './reviews.ts';
import {
  activateContract,
  DRAFT_PUBLISH,
  type Base,
  brokerToken,
  cached,
  cachedBlob,
  eachform,
  eventually,
  FEATURE,
  generation,
  installBase,
  installedArtifact,
  latestRequest,
  MESSAGES,
  nextGeneration,
  offerBase,
  prop,
  publishBase,
  setStudio,
  stack,
  startStack,
  stopStack,
  APP_ENV,
} from './studio-draft-publish/stack.ts';
import {
  approveLatest,
  browserHeaders,
  buildReviewRequest,
  JOB,
  LONG,
  relay,
  requestAgain,
  send,
  shown,
  staleApproval,
  startConversation,
  step,
  supervisorPage,
} from './studio-draft-publish/steps.ts';
import { answer, editor, editorStatus, openStudio, restore, runsVersion } from './studio-ui.ts';

let browser: Browser;
let base: Base;
let admin: Page;
let conversation = '';
let recordId = '';
/** Draft 2's build, requested and left stale; draft 3's build, published. */
const builds: Record<'draft2' | 'draft3', { offer: string; artifact: string; request: string }> = {
  draft2: { offer: '', artifact: '', request: '' },
  draft3: { offer: '', artifact: '', request: '' },
};
const refusals: Record<string, string> = {};

beforeAll(async () => {
  browser = await chromium.launch();
  await startStack(browser, { ...DRAFT_PUBLISH, singleShot: true });
  await activateContract();
  base = await publishBase();
  const before = await generation();
  await installBase(base);
  await nextGeneration(before);
  await offerBase(base);
  const supervisor = await sessionCookie(USERS.acmeSupervisor.email);
  const created = await call('POST', '/api/eachform/page-submit', {
    base: stack().appUrl,
    headers: browserHeaders(supervisor),
    body: {
      surface: 'custom.page',
      feature: FEATURE,
      slug: 'job-equipment',
      pageId: 'job-equipment',
      pageContext: { jobId: JOB.id },
      formId: 'add',
      values: { name: 'Torque wrench', serial: 'TW-1042', status: 'out_of_service', notes: '' },
      idempotencyKey: crypto.randomUUID().replaceAll('-', ''),
    },
  });
  if (created.status !== 200) throw new Error(`live record: ${created.text}`);
  recordId = (await storedRecords())[0]?.id ?? '';
  ({ page: admin } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl));
  await openStudio(admin);
});

afterAll(async () => {
  for (const [name, text] of Object.entries(refusals))
    process.stdout.write(`refusal ${name}: ${text}\n`);
  await browser?.close();
  await stopStack();
});

describe('M4 slice 2: publishing a Studio draft', () => {
  it('builds exactly the saved draft for tenant A, reviews it with its origin bound, and requests it', async () => {
    conversation = await startConversation(admin);
    await send(
      admin,
      'Add a page that lists all out of service equipment for the shop leads.',
      'clarification',
    );
    await answer(admin, /^Supervisors/);
    await send(
      admin,
      'Change the navigation label to Shop: out of service and show the serial number first.',
      'draft',
    );
    await buildReviewRequest(admin, 2, '1.1.0');

    const view = await shown(conversation);
    const candidate = prop(view, 'candidates', 0);
    expect(candidate).toMatchObject({
      draftVersion: 2,
      state: 'ready',
      planDigest: prop(view, 'draft', 'planDigest'),
      manifestDigest: prop(view, 'draft', 'manifestDigest'),
      build: { state: 'succeeded' },
      publication: { state: 'awaiting_approval', version: '1.1.0' },
    });
    const request = await latestRequest('tenant-a');
    builds.draft2 = {
      offer: String(prop(candidate, 'offer')),
      artifact: String(prop(candidate, 'artifactDigest')),
      request: String(request['id']),
    };
    expect(request).toMatchObject({
      origin: 'studio_draft',
      artifactDigest: builds.draft2.artifact,
    });
    expect(prop(request, 'binding', 'origin')).toEqual({
      kind: 'studio_draft',
      conversation,
      draft: 2,
      plan: prop(candidate, 'planDigest'),
      planManifest: prop(candidate, 'manifestDigest'),
      base: base.artifact,
    });
    expect(prop(request, 'binding', 'manifest')).toBe(prop(candidate, 'manifestDigest'));
  });

  it('keeps 1.0.0 live while the request waits, and answers duplicates with what exists', async () => {
    expect(await installedArtifact()).toBe(base.artifact);
    const supervisor = await sessionCookie(USERS.acmeSupervisor.email);
    expect((await supervisorPage(supervisor, 'equipment-out-of-service', {})).status).toBe(404);
    expect((await supervisorPage(supervisor, 'job-equipment', { jobId: JOB.id })).status).toBe(200);

    const cookie = await sessionCookie(USERS.acmeAdmin.email);
    const again = await relay(
      cookie,
      'POST',
      `authoring/conversations/${conversation}/candidates`,
      { draftVersion: 2 },
    );
    expect(again.status).toBe(200);
    expect(prop(again.body, 'candidates')).toHaveLength(1);
    const preview = await relay(cookie, 'GET', `offers/${builds.draft2.offer}/preview`);
    const asked = await relay(cookie, 'POST', `offers/${builds.draft2.offer}/publication`, {
      bindingDigest: prop(preview.body, 'binding', 'digest'),
    });
    expect(prop(asked.body, 'id')).toBe(builds.draft2.request);
    const listed = prop(await eachform('publisher', 'publication', 'list', ...APP_ENV), 'requests');
    expect(Array.isArray(listed) ? listed.length : 0).toBe(1);
  });

  it('refuses a stale approval after a policy change, a changed installation and a refined draft', async () => {
    // Policy: the owner turns Studio off for tenant A, then on again.
    const first = String((await latestRequest('tenant-a'))['bindingDigest']);
    await setStudio('tenant-a', false);
    refusals['stale (policy)'] = await staleApproval('policy', builds.draft2, first);
    await setStudio('tenant-a', true);

    // Base: the provider turns the installed revision off, then installs 1.0.0 again.
    let binding = await requestAgain(builds.draft2.offer);
    builds.draft2.request = String((await latestRequest('tenant-a'))['id']);
    await eachform(
      'publisher',
      'disable',
      'tenant-a',
      FEATURE,
      ...APP_ENV,
      '--reason',
      'Maintenance window',
    );
    refusals['stale (base)'] = await staleApproval('base', builds.draft2, binding);
    await installBase(base);

    // Draft: the admin refines after asking.
    binding = await requestAgain(builds.draft2.offer);
    builds.draft2.request = String((await latestRequest('tenant-a'))['id']);
    // The page still shows the conversation (requests do not change it): refine it there.
    await send(admin, MESSAGES.retitle, 'draft');
    refusals['stale (draft)'] = await staleApproval('draft', builds.draft2, binding);
    // Draft 3 is unchecked: a draft again, with Publish to check it.
    await step(admin, 'draft');
    const cookie = await sessionCookie(USERS.acmeAdmin.email);
    const asked = await relay(cookie, 'POST', `offers/${builds.draft2.offer}/publication`, {
      bindingDigest: binding,
    });
    expect(asked.status).toBe(409);
    expect(prop(asked.body, 'code')).toBe('stale_draft');
    refusals['request of an outdated draft build'] = String(prop(asked.body, 'message'));
  });

  it('the provider approves draft 3; Studio shows it active once the runtime runs it, digests intact', async () => {
    await buildReviewRequest(admin, 3, '1.1.0');
    const view = await shown(conversation);
    const candidate = prop(view, 'candidates', 0);
    const before = await generation();
    const approved = await approveLatest();
    builds.draft3 = {
      offer: String(prop(candidate, 'offer')),
      artifact: approved.artifact,
      request: approved.id,
    };
    expect(approved.artifact).toBe(prop(candidate, 'artifactDigest'));
    await editorStatus(admin, 'data-state', 'active', LONG);
    await admin.getByTestId('draft-status').getByText('Live for your team.').waitFor();
    await runsVersion(admin, FEATURE, /^Version 1\.1\.0, from your Studio draft 3/);
    const active = await nextGeneration(before);

    // plan → lowered manifest → artifact → review binding → approval → snapshot → runtime cache.
    const planDigest = String(prop(candidate, 'planDigest'));
    const manifest = String(prop(candidate, 'manifestDigest'));
    expect(planDigest).toBe(prop(view, 'draft', 'planDigest'));
    expect(manifest).toBe(prop(view, 'draft', 'manifestDigest'));
    const request = await latestRequest('tenant-a');
    expect(request).toMatchObject({ state: 'approved', bindingDigest: approved.binding });
    expect(prop(request, 'binding', 'origin', 'plan')).toBe(planDigest);
    expect(prop(request, 'binding', 'artifact')).toBe(approved.artifact);
    const runtime = await eventually('the runtime cache holds the draft build', async () => {
      const generationNow = prop(cached('state.json'), 'active');
      const sync = cached(`generations/${String(generationNow)}/sync.json`);
      const installed = prop(sync, 'snapshot', 'payload', 'installations');
      return Array.isArray(installed) &&
        installed.some((item) => prop(item, 'artifact') === approved.artifact)
        ? { generationNow, installed }
        : undefined;
    });
    expect(Number(runtime.generationNow)).toBeGreaterThanOrEqual(active);
    const envelope = cached(`artifacts/${approved.artifact.slice('sha256:'.length)}.json`);
    expect(prop(envelope, 'payload', 'manifest', 'digest')).toBe(manifest);
    const manifestBytes = cachedBlob(manifest);
    expect(`sha256:${createHash('sha256').update(manifestBytes).digest('hex')}`).toBe(manifest);
    const acknowledged = await eventually('installation acknowledged', async () => {
      const installations = prop(
        await eachform('publisher', 'installations', 'list', ...APP_ENV),
        'installations',
      );
      const row = Array.isArray(installations)
        ? installations.find((item) => prop(item, 'tenant') === 'tenant-a')
        : undefined;
      return prop(row, 'observed', 'artifact') === approved.artifact ? row : undefined;
    });
    process.stdout.write(
      `M4 slice 2 digest chain: plan ${planDigest} -> manifest ${manifest} -> artifact ${approved.artifact} -> binding ${approved.binding} -> request ${approved.id} -> generation ${String(runtime.generationNow)} (observed ${String(prop(acknowledged, 'observed', 'generation'))})\n`,
    );

    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor
      .getByRole('navigation')
      .first()
      .getByRole('link', { name: 'Shop: out of service' })
      .click();
    await supervisor.getByRole('heading', { name: 'Out-of-service equipment (shop)' }).waitFor();
    await supervisor.getByText('TW-1042', { exact: true }).waitFor();
    await supervisor.context().close();
  });

  it('another tenant sees nothing of it, and a Studio session cannot approve or install', async () => {
    const birch = await sessionCookie(USERS.birchAdmin.email);
    const unknown = crypto.randomUUID();
    for (const [method, known, missing, body] of [
      ['GET', `offers/${builds.draft3.offer}/preview`, `offers/${unknown}/preview`, undefined],
      [
        'POST',
        `offers/${builds.draft3.offer}/publication`,
        `offers/${unknown}/publication`,
        { bindingDigest: `sha256:${'0'.repeat(64)}` },
      ],
      [
        'POST',
        `authoring/conversations/${conversation}/candidates`,
        `authoring/conversations/${unknown}/candidates`,
        { draftVersion: 3 },
      ],
      ['GET', `publications/${builds.draft3.request}`, `publications/${unknown}`, undefined],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one operation at a time
      const [a, b] = await Promise.all([
        relay(birch, method, known, body),
        relay(birch, method, missing, body),
      ]);
      expect({ status: a.status, body: a.body }).toMatchObject({
        status: 404,
        body: { code: 'not_found' },
      });
      expect({ status: b.status, body: b.body }).toEqual({ status: a.status, body: a.body });
    }
    const birchFeatures = await relay(birch, 'GET', 'features');
    expect(JSON.stringify(birchFeatures.body)).not.toContain(builds.draft3.offer);

    const issued = await call('POST', '/api/v1/studio/sessions', {
      base: stack().managementUrl,
      token: brokerToken(),
      body: {
        tenantExternalId: 'tenant-a',
        actorId: 'acme-admin',
        role: 'admin',
        audience: 'studio',
        nonce: crypto.randomUUID(),
      },
    });
    const session = String(prop(issued.body, 'token'));
    const envPath = '/api/v1/apps/fieldservice/environments/development';
    const direct = await call(
      'POST',
      `${envPath}/publication-requests/${builds.draft3.request}/approve`,
      {
        base: stack().managementUrl,
        token: session,
        body: { artifactDigest: builds.draft3.artifact, bindingDigest: `sha256:${'0'.repeat(64)}` },
      },
    );
    expect(direct.status).toBe(401);
    const issued2 = await call('POST', '/api/v1/studio/sessions', {
      base: stack().managementUrl,
      token: brokerToken(),
      body: {
        tenantExternalId: 'tenant-a',
        actorId: 'acme-admin',
        role: 'admin',
        audience: 'studio',
        nonce: crypto.randomUUID(),
      },
    });
    const install = await call('PUT', `${envPath}/installations/tenant-a/${FEATURE}`, {
      base: stack().managementUrl,
      token: String(prop(issued2.body, 'token')),
      body: {
        artifactDigest: builds.draft2.artifact,
        grants: ['jobs.read'],
        collections: ['equipment'],
      },
    });
    expect(install.status).toBe(401);
  });

  it('restores 1.0.0 as a new deployment; the record stays readable and editable', async () => {
    const dialog = await restore(admin, FEATURE, '1.0.0');
    await dialog.waitFor({ state: 'hidden' });
    // A restore has no exception from the publish policy (Review everything here, ADR-0027).
    await approveWaiting(eachform, APP_ENV, 'tenant-a');
    await runsVersion(admin, FEATURE, /^Version 1\.0\.0, from FieldOps/);
    expect(await installedArtifact()).toBe(base.artifact);
    const cookie = await sessionCookie(USERS.acmeSupervisor.email);
    const listed = await supervisorPage(cookie, 'job-equipment', { jobId: JOB.id });
    expect(JSON.stringify(listed.body)).toContain(recordId);
    const edited = await call('POST', '/api/eachform/page-submit', {
      base: stack().appUrl,
      headers: browserHeaders(cookie),
      body: {
        surface: 'custom.page',
        feature: FEATURE,
        slug: 'equipment-edit',
        pageId: 'equipment-edit',
        pageContext: { recordId },
        formId: 'item',
        values: { name: 'Torque wrench', serial: 'TW-1042', status: 'ok', notes: 'Calibrated' },
        expectedVersion: 1,
        idempotencyKey: crypto.randomUUID().replaceAll('-', ''),
      },
    });
    expect(edited.status).toBe(200);
  });

  it('shows a draft the sample data rejects as a failed build, with the reason', async () => {
    await startConversation(admin);
    await send(admin, MESSAGES.required, 'draft');
    await editor(admin).getByRole('button', { name: 'Publish', exact: true }).click();
    const failed = admin.getByTestId('draft-build-failed');
    await failed.waitFor(LONG);
    refusals['build failure'] = (await failed.textContent()) ?? '';
    expect(refusals['build failure']).toContain("does not accept FieldOps' sample data");
    const dialog = admin.getByTestId('publish-dialog');
    await dialog.getByRole('button', { name: 'Check again' }).waitFor();
    await dialog.getByRole('button', { name: 'Change the draft' }).click();
    await editorStatus(admin, 'data-status', 'blocked');
    expect(await installedArtifact()).toBe(base.artifact);
  });

  it('publishes a draft with a new storage layout, then refuses to restore past it', async () => {
    await startConversation(admin);
    await send(admin, MESSAGES.location, 'draft');
    await buildReviewRequest(admin, 1, '2.0.0');
    const previous = await generation();
    await approveLatest();
    await runsVersion(admin, FEATURE, /^Version 2\.0\.0, from your Studio draft 1/);
    // The text follows the installation; wait for the runtime to run it before comparing.
    const before = await nextGeneration(previous);
    const dialog = await restore(admin, FEATURE, '1.0.0');
    const refusal = dialog.getByTestId('studio-problem');
    await refusal.waitFor();
    refusals['incompatible restore'] = (await refusal.textContent()) ?? '';
    expect(refusals['incompatible restore']).toBe(
      "Revision 1.0.0 cannot be restored: 'equipment' records may have been saved by revision 2.0.0 in a newer layout that revision 1.0.0 cannot keep. Your records are unchanged and the current revision keeps running.",
    );
    expect(await generation()).toBe(before);
  });
});
