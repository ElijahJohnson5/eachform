// M4 slice 3 (ADR-0025): refining a feature already published from Studio chat, end to end.
// Tenant A's admin publishes a first change from chat (Equipment Management 1.1.0, the
// out-of-service page), starts a fresh conversation on that installed revision, refines it
// (1.2.0, the page retitled) and publishes the refinement through the same review and provider
// approval; the second draft keeps the first change. A conversation open while 1.2.0 is published
// cannot build, and a build made on 1.2.0 cannot be requested once the admin restores 1.1.0 from
// its approved history: both refusals name the change. After the restore the first revision's UI
// is back, an existing record stays readable and editable, and a new conversation starts from the
// first draft's plan again. Another tenant gets uniform 404s; a missing or mismatched saved plan,
// and a plan pinned to another catalog, refuse a new conversation with a reason and leave the live
// feature untouched. Every digest along the chain is asserted.
//
// Real stack (slice 2's, own control database): management, build worker, runtime in managed
// mode, the built reference app with its Studio relay and scripted authoring, Postgres, S3 and
// Chromium.
import { createHash } from 'node:crypto';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { call, sessionCookie, storedRecords, USERS } from './harness.ts';
import { signIn } from './pages.ts';
import { approveWaiting } from './reviews.ts';
import {
  activateContract,
  type Base,
  brokerToken,
  cached,
  cachedBlob,
  controlSql,
  eachform,
  APP_ENV,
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
  stack,
  startStack,
  stopStack,
} from './studio-draft-publish/stack.ts';
import {
  approveLatest,
  browserHeaders,
  buildReviewRequest,
  JOB,
  LONG,
  relay,
  send,
  shown,
  startConversation,
  supervisorPage,
} from './studio-draft-publish/steps.ts';
import {
  admin as adminCookie,
  emptyRevision,
  logChain,
  previewPage,
  readyBuild,
  type Revision,
  runtimeRuns,
  startByRelay,
  startRefused,
  turnByRelay,
} from './studio-refine/steps.ts';

let browser: Browser;
let base: Base;
let page: Page;
let recordId = '';
const first = emptyRevision();
const second = emptyRevision();
const refusals: Record<string, string> = {};
let restoreRequest = '';
let restoreGeneration = 0;

beforeAll(async () => {
  browser = await chromium.launch();
  await startStack(browser, {
    name: 'studio-refine',
    database: 'eachform_control_e2e_studio_refine',
  });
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
  ({ page } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl));
  await page.goto('/studio');
});

afterAll(async () => {
  for (const [name, text] of Object.entries(refusals))
    process.stdout.write(`refusal ${name}: ${text}\n`);
  await browser?.close();
  await stopStack();
});

/** Approves the newest request and records the chain of the build it installs. */
async function approveAndRecord(revision: Revision, conversation: string): Promise<void> {
  const view = await shown(conversation);
  const candidate = prop(view, 'candidates', 0);
  const before = await generation();
  const approved = await approveLatest();
  Object.assign(revision, {
    conversation,
    draft: Number(prop(candidate, 'draftVersion')),
    plan: String(prop(candidate, 'planDigest')),
    manifest: String(prop(candidate, 'manifestDigest')),
    artifact: approved.artifact,
    binding: approved.binding,
    request: approved.id,
  });
  // plan = saved draft = candidate = binding origin; manifest = draft = binding = artifact.
  expect(revision.plan).toBe(prop(view, 'draft', 'planDigest'));
  expect(revision.manifest).toBe(prop(view, 'draft', 'manifestDigest'));
  expect(approved.artifact).toBe(prop(candidate, 'artifactDigest'));
  const request = await latestRequest('tenant-a');
  expect(request).toMatchObject({ state: 'approved', origin: 'studio_draft' });
  expect(prop(request, 'binding', 'origin', 'plan')).toBe(revision.plan);
  expect(prop(request, 'binding', 'origin', 'planManifest')).toBe(revision.manifest);
  expect(prop(request, 'binding', 'manifest')).toBe(revision.manifest);
  await nextGeneration(before);
  revision.generation = await runtimeRuns(revision.artifact);
  const envelope = cached(`artifacts/${revision.artifact.slice('sha256:'.length)}.json`);
  expect(prop(envelope, 'payload', 'manifest', 'digest')).toBe(revision.manifest);
  const manifestBytes = cachedBlob(revision.manifest);
  expect(`sha256:${createHash('sha256').update(manifestBytes).digest('hex')}`).toBe(
    revision.manifest,
  );
}

/** The supervisor's shop page: its menu entry and heading. */
async function supervisorSees(heading: string): Promise<void> {
  const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
  await supervisor
    .getByRole('navigation')
    .first()
    .getByRole('link', { name: 'Shop: out of service' })
    .click();
  await supervisor.getByRole('heading', { name: heading, exact: true }).waitFor(LONG);
  await supervisor.getByText('TW-1042', { exact: true }).waitFor();
  await supervisor.context().close();
}

describe('M4 slice 3: refining a feature published from Studio chat', () => {
  it('publishes a first change from chat (1.1.0, the out-of-service page)', async () => {
    const conversation = await startConversation(page);
    await send(
      page,
      'Add a page that lists all out of service equipment for the shop leads.',
      'clarification',
    );
    await page
      .getByTestId('authoring-turn')
      .last()
      .getByRole('button', { name: /^Supervisors/ })
      .click();
    await page
      .getByTestId('authoring-turn')
      .last()
      .and(page.locator('[data-kind="draft"]'))
      .waitFor();
    await send(
      page,
      'Change the navigation label to Shop: out of service and show the serial number first.',
      'draft',
    );
    await buildReviewRequest(page, 2, '1.1.0');
    await approveAndRecord(first, conversation);
    expect(prop(await latestRequest('tenant-a'), 'binding', 'origin', 'base')).toBe(base.artifact);
    await page
      .getByText('Your organization runs revision 1.1.0 (your Studio draft 2).')
      .waitFor(LONG);
    logChain('first publish', first);
    await supervisorSees('Out-of-service equipment');
  });

  it('starts a fresh conversation on the installed Studio revision and refines it, keeping the first change', async () => {
    await page.getByRole('button', { name: 'Start over' }).click();
    const conversation = await startConversation(page);
    await page
      .getByTestId('authoring-base')
      .getByText(
        /^Refining Equipment management 1\.1\.0 \(your Studio draft 2\), installed [A-Z][a-z]{2} \d{1,2}, \d{4}\./,
      )
      .waitFor();
    const view = await shown(conversation);
    expect(prop(view, 'conversation', 'base')).toMatchObject({
      version: '1.1.0',
      artifactDigest: first.artifact,
      manifestDigest: first.manifest,
      origin: {
        kind: 'studio_draft',
        conversation: first.conversation,
        draftVersion: 2,
        planDigest: first.plan,
        manifestDigest: first.manifest,
      },
    });
    expect(prop(view, 'notice')).toBeNull();
    // The installed preview is the first draft's lowering: its shop page is there.
    expect(
      previewPage(prop(view, 'installed', 'preview'), 'equipment-out-of-service'),
    ).toMatchObject({
      title: 'Out-of-service equipment',
      navigation: { label: 'Shop: out of service' },
    });

    await send(page, MESSAGES.refine, 'draft');
    const refined = await shown(conversation);
    const shop = previewPage(prop(refined, 'draft', 'preview'), 'equipment-out-of-service');
    // The second draft keeps the first customization (menu label, serial first) and retitles it.
    expect(shop).toMatchObject({
      title: 'Out-of-service equipment (refined)',
      navigation: { label: 'Shop: out of service' },
    });
    expect(JSON.stringify(shop)).toMatch(/"Serial".*"Name".*"Job"/);
    expect(prop(refined, 'draft', 'planDigest')).not.toBe(first.plan);
    await buildReviewRequest(page, 1, '1.2.0');
    const request = await latestRequest('tenant-a');
    expect(prop(request, 'binding', 'origin')).toMatchObject({
      kind: 'studio_draft',
      conversation,
      draft: 1,
      base: first.artifact,
    });
    second.conversation = conversation;
  });

  it('a publish while a conversation is open makes its build stale, naming the change', async () => {
    // A third conversation on 1.1.0, with a draft, before the provider approves 1.2.0.
    const open = String(prop(await startByRelay(), 'conversation', 'id'));
    await turnByRelay(open, MESSAGES.concurrent);
    await approveAndRecord(second, second.conversation);
    await page
      .getByText('Your organization runs revision 1.2.0 (your Studio draft 1).')
      .waitFor(LONG);
    logChain('second publish', second);
    await supervisorSees('Out-of-service equipment (refined)');

    const built = await relay(
      await adminCookie(),
      'POST',
      `authoring/conversations/${open}/candidates`,
      {
        draftVersion: 1,
      },
    );
    expect(built.status).toBe(409);
    expect(built.body).toEqual({
      code: 'stale_base',
      message:
        "Your organization's installed equipment-management changed after this draft was written from revision 1.1.0 (your Studio draft 2): revision 1.2.0 (your Studio draft 1) was published. Nothing was built; start a new conversation from the installed revision.",
    });
    refusals['concurrent publish (build)'] = String(prop(built.body, 'message'));
    expect(prop(await shown(open), 'candidates')).toEqual([]);
  });

  it('restores the first Studio revision from its history; a build made on 1.2.0 cannot be requested', async () => {
    // A conversation on 1.2.0 builds a draft for review before the restore.
    const later = String(prop(await startByRelay(), 'conversation', 'id'));
    expect(prop(await shown(later), 'conversation', 'base', 'origin', 'planDigest')).toBe(
      second.plan,
    );
    await turnByRelay(later, MESSAGES.concurrent);
    const asked = await relay(
      await adminCookie(),
      'POST',
      `authoring/conversations/${later}/candidates`,
      {
        draftVersion: 1,
      },
    );
    expect(asked.status).toBe(201);
    const candidate = await readyBuild(later);
    const offer = String(prop(candidate, 'offer'));
    const preview = await relay(await adminCookie(), 'GET', `offers/${offer}/preview`);
    const binding = String(prop(preview.body, 'binding', 'digest'));

    const before = await generation();
    const publishing = page.getByTestId(`feature-${FEATURE}`);
    await publishing.getByRole('button', { name: 'Restore 1.1.0' }).click();
    // A restore has no exception from the publish policy (Review everything here, ADR-0027).
    await approveWaiting(eachform, APP_ENV, 'tenant-a');
    await page
      .getByText('Your organization runs revision 1.1.0 (your Studio draft 2).')
      .waitFor(LONG);
    expect(await installedArtifact()).toBe(first.artifact);
    await nextGeneration(before);
    restoreGeneration = await runtimeRuns(first.artifact);
    const features = await relay(await adminCookie(), 'GET', 'features');
    const restored = prop(features.body, 'features', 0, 'requests', 0);
    expect(restored).toMatchObject({ kind: 'rollback', artifactDigest: first.artifact });
    restoreRequest = String(prop(restored, 'id'));
    process.stdout.write(
      `M4 slice 3 restore: artifact ${first.artifact} request ${restoreRequest} generation ${restoreGeneration}\n`,
    );

    const stale = await relay(await adminCookie(), 'POST', `offers/${offer}/publication`, {
      bindingDigest: binding,
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      code: 'stale_base',
      message:
        "Your organization's installed equipment-management changed after this draft was written from revision 1.2.0 (your Studio draft 1): revision 1.1.0 (your Studio draft 2) was restored. Start a new conversation from the installed revision.",
    });
    refusals['concurrent restore (request)'] = String(prop(stale.body, 'message'));
  });

  it('after the restore, the first UI is back and the record is readable and editable', async () => {
    await supervisorSees('Out-of-service equipment');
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

    // A new conversation starts from the first draft's plan again (selected by the artifact).
    await page.getByRole('button', { name: 'Start over' }).click();
    const conversation = await startConversation(page);
    await page
      .getByTestId('authoring-base')
      .getByText(/1\.1\.0 \(your Studio draft 2\)/)
      .waitFor();
    expect(prop(await shown(conversation), 'conversation', 'base', 'origin')).toMatchObject({
      conversation: first.conversation,
      planDigest: first.plan,
      manifestDigest: first.manifest,
    });
  });

  it('another tenant gets uniform 404s for the conversations and builds', async () => {
    const birch = await sessionCookie(USERS.birchAdmin.email);
    const unknown = crypto.randomUUID();
    for (const [method, known, missing, body] of [
      [
        'GET',
        `authoring/conversations/${second.conversation}`,
        `authoring/conversations/${unknown}`,
        undefined,
      ],
      [
        'POST',
        `authoring/conversations/${second.conversation}/turns`,
        `authoring/conversations/${unknown}/turns`,
        { message: 'Anything', expectedVersion: 1 },
      ],
      [
        'POST',
        `authoring/conversations/${second.conversation}/candidates`,
        `authoring/conversations/${unknown}/candidates`,
        { draftVersion: 1 },
      ],
      ['GET', `publications/${second.request}`, `publications/${unknown}`, undefined],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one operation at a time
      const [a, b] = await Promise.all([
        relay(birch, method, known, body),
        relay(birch, method, missing, body),
      ]);
      expect({ status: a.status, body: a.body }).toEqual({
        status: 404,
        body: { code: 'not_found' },
      });
      expect({ status: b.status, body: b.body }).toEqual({ status: a.status, body: a.body });
    }
  });

  it('a missing or mismatched saved plan, or another catalog, refuses a new conversation and changes nothing', async () => {
    const where = 'conversation_id = $1 AND version = $2';
    const [row] = await controlSql(
      `SELECT plan::text AS plan FROM studio_conversation_drafts WHERE ${where}`,
      [first.conversation, first.draft],
    );
    const original = String(prop(row, 'plan'));
    const generationBefore = await generation();

    await controlSql(
      `UPDATE studio_conversation_drafts
          SET plan = jsonb_set(plan, '{pages,equipment-out-of-service,title}', '"Tampered"') WHERE ${where}`,
      [first.conversation, first.draft],
    );
    refusals['mismatched base'] = await startRefused(page);
    expect(refusals['mismatched base']).toBe(
      'Studio cannot refine revision 1.1.0 (your Studio draft 2) of equipment-management: the saved plan of your Studio draft 2 does not match the installed build (plan digest). Nothing was changed and your installed revision keeps running. Studio does not rebuild or move a revision by itself; ask your FieldOps provider to check it.',
    );
    await controlSql(`UPDATE studio_conversation_drafts SET plan = $3::jsonb WHERE ${where}`, [
      first.conversation,
      first.draft,
      original,
    ]);

    await controlSql(`UPDATE studio_conversation_drafts SET version = 1000 WHERE ${where}`, [
      first.conversation,
      first.draft,
    ]);
    refusals['missing base'] = await startRefused(page);
    expect(refusals['missing base']).toBe(
      'Studio cannot refine revision 1.1.0 of equipment-management: the saved plan of your Studio draft 2 is not on record. Nothing was changed and your installed revision keeps running. Restore a revision your provider published, or ask your FieldOps provider to publish this change as a revision, then start a new conversation.',
    );
    await controlSql(
      `UPDATE studio_conversation_drafts SET version = $2 WHERE conversation_id = $1 AND version = 1000`,
      [first.conversation, first.draft],
    );

    // The host's catalog changed since the plan was written (a start pinned to another catalog).
    const contract = String(prop(await startByRelay(), 'conversation', 'pins', 'contract'));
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
    const pins = await call('POST', '/api/v1/studio/conversations', {
      base: stack().managementUrl,
      token: String(prop(issued.body, 'token')),
      body: {
        feature: FEATURE,
        catalogDigest: `sha256:${'9'.repeat(64)}`,
        contractDigest: contract,
      },
    });
    expect(pins.status).toBe(409);
    expect(prop(pins.body, 'code')).toBe('base_pins_changed');
    refusals['pins changed'] = String(prop(pins.body, 'message'));
    expect(refusals['pins changed']).toBe(
      'Revision 1.1.0 (your Studio draft 2) of equipment-management was written for an earlier version of what FieldOps offers features, so Studio cannot refine it as it is. Nothing was changed and it keeps running. Ask your FieldOps provider for a revision of the current version, or restore one, then start a new conversation.',
    );

    // Nothing live moved, and the repaired lineage works again.
    expect(await installedArtifact()).toBe(first.artifact);
    expect(await generation()).toBe(generationBefore);
    const again = await startByRelay();
    expect(prop(again, 'notice')).toBeNull();
    expect(prop(again, 'conversation', 'base', 'origin', 'planDigest')).toBe(first.plan);
  });
});
