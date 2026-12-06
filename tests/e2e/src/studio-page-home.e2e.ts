// Studio's page-aware Home: a tenant admin opens Customize on a job page and sees what is on that
// page first; adds "Equipment on this job" there from the page's own prompt (the turn names the
// page's slot, so the draft is a panel in the job sidebar); sees it previewed in place on that
// job page with that job's context; publishes it (a new panel waits for the provider, who
// approves it); then it shows on every job page and lists its records about that job only.
// "Change" on the job page opens it to change further. Opened from Settings, Home is unchanged.
// Another organization sees none of it.
//
// Everything is real: management, the build worker, the runtime in managed mode, the built
// reference app with its Studio relay on the scripted adapter, Postgres, S3 and Chromium, on the
// E3-c stack with its own control database. Set E2E_SCREENS to a directory to keep screenshots
// (E2E_SCREENS_PHASE names its subdirectory, default `after`); `-t screens` takes only those.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { chromium, type Browser, type Locator, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { JOBS, USERS } from './harness.ts';
import { consolePage, ENV_PATH } from './m5/stack.ts';
import { REPO } from './managed/stack.ts';
import { signIn } from './pages.ts';
import { approveWaiting, waitingReview } from './reviews.ts';
import { featuresOf, setPreset, startBlankStack } from './studio-blank/stack.ts';
import { liveInEditor, useTemplate } from './studio-blank/steps.ts';
import {
  APP_ENV,
  eachform,
  generation,
  isObject,
  nextGeneration,
  prop,
  stack,
  stopStack,
  type Suite,
} from './studio-draft-publish/stack.ts';
import { editor, editorStatus, LONG, openStudio, STUDIO_RELAY } from './studio-ui.ts';

const SUITE: Suite = {
  name: 'studio-page-home',
  database: 'eachform_control_e2e_studio_page_home',
};
const SLOT = 'job.details.sidebar';
const JOB = JOBS.acmeCommercialHigh;
const OTHER_JOB = JOBS.acmeCommercialLow;
const ASK =
  'Add the equipment we brought to this job: what it is, who has it and when it is due back.';
const PHASE = process.env['E2E_SCREENS_PHASE'] ?? 'after';
const SCREENS =
  process.env['E2E_SCREENS'] === undefined ? undefined : `${process.env['E2E_SCREENS']}/${PHASE}`;

let browser: Browser;
let admin: Page;
let feature = '';

async function shot(page: Page | Locator, name: string): Promise<void> {
  if (SCREENS === undefined) return;
  mkdirSync(SCREENS, { recursive: true });
  await page.screenshot({ path: `${SCREENS}/${name}.png` });
}

/**
 * The scripted turn for "Add something here": it answers only when the brief names the job
 * sidebar as the place (so the place has to travel from the page's prompt to the model), with
 * the eval's batch: a collection, a panel in the slot listing this job's equipment, and a page
 * that adds to it.
 */
function placeStep(): unknown {
  const answers: unknown = JSON.parse(
    readFileSync(`${REPO}packages/authoring/evals/scripted.json`, 'utf8'),
  );
  const batches = prop(answers, 'place-create-equipment-here', 'batches');
  if (!Array.isArray(batches))
    throw new Error('no scripted batches for place-create-equipment-here');
  return {
    when: { includes: ['equipment we brought'], place: SLOT },
    tools: [
      ...batches.map((batch) => ({
        name: 'plan_apply',
        input: { ops: prop(batch, 'ops'), reason: 'scripted' },
      })),
      {
        name: 'finish',
        input: {
          summary:
            'Added Equipment on this job to the job page: what was brought, who has it and when it is due back, with a page to add equipment.',
          notes: [],
        },
      },
    ],
  };
}

/** Live previews: the provider's policy lets drafts read the organization's data. */
async function previewLive(): Promise<void> {
  const shown = await eachform('publisher', 'policy', 'show', ...APP_ENV);
  const policy = prop(shown, 'policy');
  if (!isObject(policy)) throw new Error(`policy show: ${JSON.stringify(shown)}`);
  const file = `${stack().config.dir}/policy-preview-live.json`;
  writeFileSync(file, JSON.stringify({ ...policy, preview: { data: 'live-read-only' } }));
  await eachform('publisher', 'policy', 'set', file, ...APP_ENV);
}

/** Opens Customize on the job page; returns the drawer. */
async function customizeJob(page: Page, job: { readonly id: string } = JOB) {
  await page.goto(`/jobs/${job.id}`);
  await page.getByRole('heading', { level: 1 }).waitFor();
  await page.getByRole('button', { name: 'Customize' }).click();
  const drawer = page.getByRole('dialog', { name: 'Customize FieldOps' });
  await drawer.waitFor();
  return drawer;
}

beforeAll(async () => {
  browser = await chromium.launch();
  await startBlankStack(browser, SUITE);
  const path = `${REPO}target/e2e-managed-${SUITE.name}/authoring.script.json`;
  const written: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const steps = prop(written, 'steps');
  writeFileSync(
    path,
    JSON.stringify({ script: 1, steps: [placeStep(), ...(Array.isArray(steps) ? steps : [])] }),
  );
  await setPreset('recommended');
  await previewLive();
  ({ page: admin } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl));
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
});

describe('Customize on a job page', () => {
  it('is about the job page first: what is on it, and adding to it', async () => {
    const drawer = await customizeJob(admin);
    await drawer.getByRole('heading', { name: 'This job page', exact: true }).waitFor(LONG);
    const here = drawer.getByTestId('studio-on-this-page');
    await here.getByRole('heading', { name: 'On this job page' }).waitFor();
    await here.getByText('Nothing is customized on this job page yet.').waitFor();
    await drawer.getByLabel('Add something to this job page').waitFor();
    // The page has a region: Rearrange opens the region editor (E6-p, `studio-regions.e2e.ts`).
    const rearrange = drawer.getByTestId('studio-rearrange');
    expect(await rearrange.getByRole('button', { name: 'Rearrange', exact: true }).count()).toBe(1);
    await drawer.getByTestId('studio-elsewhere').waitFor();
    await shot(admin, 'job-page-home');
  });

  it('adds a panel here, previewed in place on this job page with this job', async () => {
    const drawer = admin.getByRole('dialog', { name: 'Customize FieldOps' });
    await drawer.getByLabel('Add something to this job page').fill(ASK);
    await drawer.getByLabel('Called').fill('Job equipment');
    const started = admin.waitForResponse(
      (response) =>
        response.url().endsWith(`${STUDIO_RELAY}/authoring/conversations`) &&
        response.request().method() === 'POST',
    );
    const turn = admin.waitForRequest(
      (request) => request.url().endsWith('/turns') && request.method() === 'POST',
    );
    // The draft's panel is read live for this job, through the relay's preview.
    const previewed = admin.waitForRequest(
      (request) =>
        request.url().endsWith('/preview') &&
        prop(request.postDataJSON(), 'slug') === 'job-kit' &&
        prop(request.postDataJSON(), 'pageContext', 'jobId') === JOB.id,
      LONG,
    );
    await drawer.getByRole('button', { name: 'Start', exact: true }).click();
    const body: unknown = await (await started).json();
    feature = String(prop(body, 'conversation', 'feature'));
    expect(prop((await turn).postDataJSON(), 'place')).toEqual({ slot: SLOT });
    await editor(admin)
      .getByTestId('authoring-turn')
      .last()
      .and(admin.locator('[data-kind="draft"]'))
      .waitFor(LONG);
    await editorStatus(admin, 'data-status', 'draft');

    // Behind the drawer, the job page's sidebar shows the draft panel, labelled as a draft.
    const sidebar = admin.getByRole('complementary', { name: 'Job information' });
    const draft = sidebar.getByRole('region', { name: /^Previewing draft/ });
    await draft.waitFor(LONG);
    await draft.getByText('Equipment on this job').waitFor(LONG);
    // With no equipment yet, the panel still offers the page that adds it.
    await draft.getByRole('link', { name: 'Add equipment' }).waitFor(LONG);
    // What changed names the place, and says why a permission the panel never uses is asked for.
    const drafted = editor(admin).getByTestId('authoring-turn').last();
    await drafted
      .getByText('Added the panel “Equipment on this job” to the sidebar of the job details page')
      .waitFor(LONG);
    await drafted
      .getByText(
        /Record an installation inspection.*needed to show a panel in the sidebar of the job details page/,
      )
      .waitFor(LONG);
    expect(await drawer.textContent()).not.toContain('job.details');
    expect(await draft.textContent()).toContain('Real data · nothing you do here is saved');
    await previewed;
    await shot(admin, 'job-page-draft-in-place');
    if (SCREENS !== undefined) {
      // Wide enough that the drawer does not cover the job page's sidebar.
      const size = admin.viewportSize();
      await admin.setViewportSize({ width: 2400, height: 1000 });
      await shot(admin, 'job-page-draft-in-place-wide');
      if (size) await admin.setViewportSize(size);
    }

    // Nobody else sees it.
    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor.goto(`/jobs/${JOB.id}`);
    await supervisor.getByRole('heading', { level: 1 }).waitFor();
    expect(await supervisor.getByText('Equipment on this job').count()).toBe(0);
    await supervisor.context().close();
  });

  it('publishes it into the job page: after the provider approves, every job page shows it', async () => {
    const before = await generation();
    // A new panel on a host page is reviewed by the provider even under Recommended.
    await editor(admin).getByRole('button', { name: 'Publish', exact: true }).click();
    const dialog = admin.getByRole('dialog', { name: 'Publish to your team?' });
    const outlook = dialog
      .getByTestId('policy-outlook')
      .and(admin.locator('[data-outcome="review"]'));
    await outlook.waitFor(LONG);
    // One plain reason, naming the place as the provider's contract describes it.
    await outlook
      .getByText(
        'Adds a panel to the sidebar of the job details page: this kind of change is reviewed before it goes live.',
      )
      .waitFor(LONG);
    expect(await dialog.textContent()).not.toContain('job.details');
    await shot(admin, 'publish-dialog');
    await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    if (SCREENS !== undefined) {
      // What the provider reviews in the Console.
      const waiting = await waitingReview(eachform, APP_ENV, 'tenant-a', 'publish');
      const owner = await consolePage(browser, stack().managementUrl);
      await owner.setViewportSize({ width: 1280, height: 1000 });
      await owner.goto(`${ENV_PATH}/reviews/${String(prop(waiting, 'id'))}`);
      await owner.getByRole('button', { name: /^Approve and publish$/ }).waitFor(LONG);
      await shot(owner, 'console-review');
      await owner.context().close();
    }
    await approveWaiting(eachform, APP_ENV, 'tenant-a', 'publish');
    await nextGeneration(before);
    await liveInEditor(admin);
    await admin
      .getByRole('dialog', { name: 'Customize FieldOps' })
      .getByRole('button', { name: 'Close' })
      .first()
      .click();

    // The panel is on the job page, for the organization, and adds through its page.
    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor.goto(`/jobs/${JOB.id}`);
    const sidebar = supervisor.getByRole('complementary', { name: 'Job information' });
    await sidebar.getByText('Equipment on this job').waitFor(LONG);
    await sidebar.getByRole('link', { name: 'Add equipment' }).click();
    await supervisor.waitForURL(`**/custom/add-kit?jobId=${JOB.id}`);
    await supervisor.getByLabel('Item').fill('Torque wrench');
    await supervisor.getByLabel('Who has it').fill('Dana');
    const saved = supervisor.waitForResponse(
      (response) =>
        response.url().includes('page-submit') && response.request().method() === 'POST',
    );
    await supervisor.getByRole('button', { name: 'Add equipment' }).click();
    expect((await saved).status()).toBe(200);
    await supervisor.goto(`/jobs/${JOB.id}`);
    await sidebar.getByText('Torque wrench').waitFor(LONG);
    // A field left empty reads as a dash, and as "Not set" to a screen reader.
    await sidebar.getByText('Not set').waitFor(LONG);
    await shot(sidebar, 'job-sidebar-published');
    // Another job's page lists only its own equipment.
    await supervisor.goto(`/jobs/${OTHER_JOB.id}`);
    await sidebar.getByText('Equipment on this job').waitFor(LONG);
    expect(await sidebar.getByText('Torque wrench').count()).toBe(0);
    await shot(supervisor, 'job-page-panel-published');
    await supervisor.context().close();
  });

  it('lists it on the job page, and Change opens it to change further', async () => {
    const drawer = await customizeJob(admin);
    const row = drawer.getByTestId(`customization-${feature}`);
    await row.getByTestId('feature-where').getByText('Shows on this job page.').waitFor(LONG);
    await shot(admin, 'job-page-home-with-panel');
    // Its history says what each version did, in the same words.
    await row.getByRole('button', { name: 'History of Job equipment' }).click();
    const history = drawer.getByTestId('studio-history');
    await history.getByTestId('revision').first().waitFor(LONG);
    await admin.waitForTimeout(500);
    await shot(admin, 'job-page-history');
    expect(await history.textContent()).not.toContain('job.details');
    await history.getByRole('button', { name: 'All customizations' }).click();
    await row.getByRole('button', { name: /^(Change|Continue changing) Job equipment$/ }).click();
    await editor(admin)
      .getByRole('heading', { name: 'Job equipment', exact: true })
      .first()
      .waitFor();
    // Its published conversation is closed, so Change starts the next one over the live version.
    const chat = drawer.getByRole('tab', { name: 'Chat' });
    if ((await chat.count()) > 0) await chat.click();
    await editor(admin).getByLabel('Describe a change').waitFor(LONG);
    await shot(admin, 'job-page-change-reopened');
    expect(
      await editor(admin).getByRole('heading', { name: 'Job equipment', exact: true }).count(),
    ).toBeGreaterThan(0);
  });

  it('opened from Settings, Home is as it always was', async () => {
    await openStudio(admin);
    await admin.getByRole('heading', { name: 'Your customizations' }).waitFor();
    expect(await admin.getByRole('heading', { name: 'This job page', exact: true }).count()).toBe(
      0,
    );
    expect(await admin.getByTestId('studio-on-this-page').count()).toBe(0);
    await admin.getByTestId(`customization-${feature}`).waitFor();
  });

  it('another organization sees none of it', async () => {
    const ids = (await featuresOf(USERS.birchAdmin.email)).map((item) => String(item['feature']));
    expect(ids).not.toContain(feature);
    const { page } = await signIn(browser, USERS.birchSupervisor.email, stack().appUrl);
    await page.goto(`/jobs/${JOBS.birchCommercialHigh.id}`);
    await page.getByRole('heading', { level: 1 }).waitFor();
    expect(await page.getByText('Equipment on this job').count()).toBe(0);
    await page.context().close();
  });
});

describe('screens', () => {
  it.skipIf(SCREENS === undefined)(
    'screens: Customize on a job page, a feature page and Settings',
    async () => {
      const { page } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl);
      await page.setViewportSize({ width: 1440, height: 960 });
      const drawer = await customizeJob(page);
      await drawer.getByRole('heading').first().waitFor(LONG);
      await page.waitForTimeout(500);
      await shot(page, 'screen-job-page-drawer');
      await openStudio(page);
      await shot(page, 'screen-settings');
      // A feature page: the provider's template, installed for the organization.
      const before = await generation();
      await useTemplate(page, 'Equipment management');
      await approveWaiting(eachform, APP_ENV, 'tenant-a', 'publish');
      await nextGeneration(before);
      await page.goto('/custom/equipment');
      await page.getByRole('heading', { name: 'Equipment', exact: true }).waitFor(LONG);
      await page.getByRole('button', { name: 'Customize' }).click();
      await page
        .getByRole('dialog', { name: 'Customize FieldOps' })
        .getByRole('heading')
        .first()
        .waitFor(LONG);
      await page.waitForTimeout(500);
      await shot(page, 'screen-feature-page-drawer');
      expect(page.url()).toContain('/custom/equipment');
      await page.context().close();
    },
  );
});
