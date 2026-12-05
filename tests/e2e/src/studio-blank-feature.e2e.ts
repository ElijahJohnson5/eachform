// E3-c (ADR-0033): a tenant admin makes a feature of their own in Studio, from nothing, and starts
// from a provider template, end to end. Under the Recommended preset a new feature goes live
// with no provider action; under Review everything it waits and the provider approves it by
// request id. The organization renames its feature (its id stays). Another organization sees
// none of it. A template no one has installed is used (reviewed), then refined and published.
//
// Everything is real: management (signing, queue, scheduler), the build worker, the runtime in
// managed mode, the built reference app with its Studio relay on the scripted adapter, Postgres,
// S3 and Chromium, on the M4 slice 2 stack with its own control database.
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { USERS } from './harness.ts';
import { signIn } from './pages.ts';
import { approveWaiting, waitingReview } from './reviews.ts';
import {
  ASK,
  featuresOf,
  installations,
  relayAs,
  setPreset,
  startBlankStack,
  TEMPLATE,
} from './studio-blank/stack.ts';
import {
  liveInEditor,
  publishFromEditor,
  startSomethingNew,
  useTemplate,
  type Started,
} from './studio-blank/steps.ts';
import {
  APP_ENV,
  eachform,
  generation,
  nextGeneration,
  prop,
  stack,
  stopStack,
  type Base,
} from './studio-draft-publish/stack.ts';
import {
  customization,
  editor,
  editorStatus,
  goHome,
  LONG,
  openStudio,
  runsVersion,
} from './studio-ui.ts';

let browser: Browser;
let template: Base;
let admin: Page;
let loaners: Started;
let yard: Started;

/** The organization's own feature as Studio lists it for tenant A's admin. */
async function own(feature: string): Promise<Record<string, unknown> | undefined> {
  return (await featuresOf(USERS.acmeAdmin.email)).find((item) => item['feature'] === feature);
}

beforeAll(async () => {
  browser = await chromium.launch();
  template = await startBlankStack(browser);
  ({ page: admin } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl));
  await openStudio(admin);
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
});

describe('E3-c: new features from blank, and templates', () => {
  it('drafts a new feature from nothing and previews it with live and sample data', async () => {
    // Nothing is installed: the prompt starts something new, and the template is on offer.
    await admin.getByTestId(`template-${TEMPLATE}`).waitFor();
    loaners = await startSomethingNew(admin, ASK.loaners, 'Loaner tools');
    expect(loaners.feature).toMatch(/^studio-tenant-[0-9a-f]{32}$/);
    await editor(admin)
      .getByRole('heading', { name: 'Loaner tools', exact: true })
      .first()
      .waitFor();
    await editorStatus(admin, 'data-status', 'draft');
    const preview = admin.getByTestId('authoring-preview');
    await preview.getByRole('heading', { name: 'Draft 1', exact: true }).waitFor();
    // The draft's pages with the organization's own jobs, read only (E4), and as a sample role on
    // the provider's synthetic sample data (never the organization's jobs).
    await preview.getByText('Real data · nothing you do here is saved').waitFor();
    await preview.getByLabel('A supervisor at your organization').check();
    await preview.getByText('Sample rooftop inverter swap').first().waitFor();
    const view = await relayAs(
      USERS.acmeAdmin.email,
      'GET',
      `authoring/conversations/${loaners.conversation}`,
    );
    expect(prop(view.body, 'conversation', 'base')).toBeNull();
    expect(prop(view.body, 'installed')).toBeNull();
    expect(prop(view.body, 'draft', 'changes')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'page_added', subject: 'tool-loans' }),
        expect.objectContaining({ kind: 'collection_added', subject: 'toolLoans' }),
      ]),
    );
    expect(await own(loaners.feature)).toMatchObject({
      name: 'Loaner tools',
      owner: 'tenant',
      origin: 'tenant',
      active: null,
    });
  });

  it('under Recommended, it goes live with no provider action', async () => {
    await setPreset('recommended');
    const before = await generation();
    await publishFromEditor(admin, '1.0.0', 'permit');
    await liveInEditor(admin);
    await nextGeneration(before);
    expect(prop(await eachform('publisher', 'reviews', 'list', ...APP_ENV), 'reviews')).toEqual([]);
    const listed = prop(await eachform('publisher', 'publication', 'list', ...APP_ENV), 'requests');
    const request: unknown = Array.isArray(listed) ? listed[0] : undefined;
    expect(request).toMatchObject({
      tenant: 'tenant-a',
      state: 'approved',
      decision: { outcome: 'permit', decidedBy: 'policy' },
    });
    expect(prop(request, 'decision', 'rules')).toContain('new-features-and-pages');
    expect(Object.keys(await installations('tenant-a'))).toEqual([loaners.feature]);

    await runsVersion(admin, loaners.feature, /^Version 1\.0\.0, from your Studio draft 1/);
    await customization(admin, loaners.feature)
      .getByTestId('feature-origin')
      .getByText('Made by your team.')
      .waitFor();

    // The organization's people use it in the app like any page.
    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor
      .getByRole('navigation')
      .first()
      .getByRole('link', { name: 'Loaner tools' })
      .click();
    await supervisor.waitForURL('**/custom/tool-loans');
    await supervisor.getByRole('heading', { name: 'Loaner tools' }).waitFor();
    await supervisor.getByText('Rooftop array installation, 48 panels').waitFor();
    await supervisor.context().close();
  });

  it('renames it; only the name changes', async () => {
    await goHome(admin);
    // Studio remembers the conversation that published it.
    await admin.getByRole('button', { name: /^(Change|Continue changing) Loaner tools$/ }).click();
    await admin.getByRole('button', { name: 'Rename Loaner tools' }).click(LONG);
    const field = admin.getByRole('textbox', { name: 'Name' });
    await field.fill('Tool loans');
    await admin.getByRole('button', { name: 'Save name' }).click();
    await editor(admin).getByRole('heading', { name: 'Tool loans', exact: true }).first().waitFor();
    expect(await own(loaners.feature)).toMatchObject({
      feature: loaners.feature,
      name: 'Tool loans',
    });
    // A name is checked by the control plane: empty is refused, nothing changes.
    const empty = await relayAs(USERS.acmeAdmin.email, 'POST', `features/${loaners.feature}/name`, {
      name: '   ',
    });
    expect({ status: empty.status, code: prop(empty.body, 'code') }).toEqual({
      status: 409,
      code: 'invalid_name',
    });
    expect(Object.keys(await installations('tenant-a'))).toEqual([loaners.feature]);
  });

  it('under Review everything, a new feature waits; the provider approves it by id', async () => {
    await setPreset('review-everything');
    yard = await startSomethingNew(admin, ASK.yard, 'Yard tools');
    await publishFromEditor(admin, '1.0.0', 'review');
    await editorStatus(admin, 'data-state', 'awaiting_approval', LONG);
    await admin
      .getByTestId('draft-status')
      .getByText('Waiting for FieldOps review. Your team gets it once FieldOps approves it.')
      .waitFor();
    const review = await waitingReview(eachform, APP_ENV, 'tenant-a', 'publish');
    expect(review).toMatchObject({ kind: 'publish', tenant: 'tenant-a' });
    expect(Object.keys(await installations('tenant-a'))).not.toContain(yard.feature);

    const before = await generation();
    await approveWaiting(eachform, APP_ENV, 'tenant-a', 'publish');
    await nextGeneration(before);
    await liveInEditor(admin);
    await runsVersion(admin, yard.feature, /^Version 1\.0\.0, from your Studio draft 1/);
  });

  it('another organization sees none of it', async () => {
    const birch = USERS.birchAdmin.email;
    const features = await featuresOf(birch);
    const ids = features.map((feature) => String(feature['feature']));
    expect(ids).not.toContain(loaners.feature);
    expect(ids).not.toContain(yard.feature);
    expect(ids.filter((id) => id.startsWith('studio-tenant-'))).toEqual([]);
    // Every way in answers the same "not found", as for a feature that does not exist.
    const missing = `studio-tenant-${'0'.repeat(32)}`;
    for (const [method, operation, body] of [
      ['GET', `authoring/conversations/${loaners.conversation}`, undefined],
      ['POST', 'authoring/conversations', { feature: loaners.feature }],
      ['POST', 'authoring/conversations', { feature: missing }],
      ['POST', `features/${loaners.feature}/name`, { name: 'Mine now' }],
      ['POST', `features/${missing}/name`, { name: 'Mine now' }],
      [
        'POST',
        `features/${loaners.feature}/rollback`,
        { targetArtifactDigest: template.artifact, expectedArtifactDigest: template.artifact },
      ],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one request at a time, each judged alone
      const answer = await relayAs(birch, method, operation, body);
      expect({ operation, status: answer.status, code: prop(answer.body, 'code') }).toEqual({
        operation,
        status: 404,
        code: 'not_found',
      });
    }
    expect(await own(loaners.feature)).toMatchObject({ name: 'Tool loans' });

    const { page } = await signIn(browser, USERS.birchSupervisor.email, stack().appUrl);
    expect(
      await page
        .getByRole('navigation')
        .first()
        .getByRole('link', { name: 'Loaner tools' })
        .count(),
    ).toBe(0);
    expect((await page.goto('/custom/tool-loans'))?.status()).toBe(404);
    await page.context().close();
  });

  it('a template no one has installed is used, then refined and published', async () => {
    // Under Review everything, using a template waits for the provider too, and Studio says so.
    await useTemplate(admin, 'Equipment management');
    const status = admin.getByTestId('offer-status');
    await status
      .getByText('Waiting for FieldOps review. Your team gets it once FieldOps approves it.')
      .waitFor(LONG);
    let before = await generation();
    await approveWaiting(eachform, APP_ENV, 'tenant-a', 'publish');
    await nextGeneration(before);
    expect((await installations('tenant-a'))[TEMPLATE]).toBe(template.artifact);
    await runsVersion(admin, TEMPLATE, /^Version 1\.0\.0, from FieldOps/);
    await customization(admin, TEMPLATE)
      .getByTestId('feature-origin')
      .getByText('From a FieldOps template.')
      .waitFor();
    expect(await admin.getByTestId(`template-${TEMPLATE}`).count()).toBe(0);

    // Refine it from the prompt, and publish under Recommended: live with no provider action.
    await setPreset('recommended');
    await admin.getByLabel('What do you want to change?').fill(ASK.outOfService);
    await admin
      .getByRole('combobox', { name: 'In' })
      .selectOption({ label: 'Equipment management' });
    await admin.getByRole('button', { name: 'Start', exact: true }).click();
    await editor(admin)
      .getByTestId('authoring-turn')
      .last()
      .and(admin.locator('[data-kind="draft"]'))
      .waitFor(LONG);
    before = await generation();
    await publishFromEditor(admin, '1.1.0', 'permit');
    await liveInEditor(admin);
    await nextGeneration(before);
    await runsVersion(admin, TEMPLATE, /^Version 1\.1\.0, from your Studio draft 1/);
    expect((await installations('tenant-a'))[TEMPLATE]).not.toBe(template.artifact);
  });
});
