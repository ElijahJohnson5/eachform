// E6 follow-up (ADR-0031, ADR-0022): one provider feature, built from ONE plan, rearranges the
// job page AND guards job completion. The plan is built with the real CLI; the build worker
// compiles the guard in its isolated container, pins the layout beside it, and the runtime
// serves both. A second layout of the page is refused wherever someone tries it, and the
// refusal names the feature in the way people see it ("Compliance layout", never its id): the
// CLI and the Console's install, the Console's rollback and Studio's History restore.
//
// Everything is real: management, the build worker (Docker), the runtime in managed mode, the
// built reference app with its Studio relay, Postgres, S3 and Chromium, on the M4 slice 2 stack
// with its own control database. Set E2E_SCREENS to a directory to keep screenshots.
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  addChecklist,
  addVerifiedPhotos,
  call,
  cloneJob,
  completeViaRest,
  JOBS,
  TENANTS,
  USERS,
} from './harness.ts';
import { REPO } from './managed/stack.ts';
import { signIn } from './pages.ts';
import {
  APP_ENV,
  eachform,
  generation,
  nextGeneration,
  prop,
  stack,
  startStack,
  stopStack,
} from './studio-draft-publish/stack.ts';
import {
  consoleCell,
  consoleInstallations,
  GUARDED_LAYOUT,
  install,
  installArgs,
  offer,
  PHOTO_REVIEW_1,
  PHOTO_REVIEW_2,
  publish,
  SUITE,
} from './studio-region-guards/steps.ts';
import { cellsBecome } from './studio-regions/steps.ts';
import { openStudio, restore } from './studio-ui.ts';

const SCREENS = process.env['E2E_SCREENS'];
const FIELDOPS = `${REPO}apps/reference-field-service/eachform`;
const JOB = JOBS.acmeCommercialHigh.id;
const LAID_OUT = ['block:jobPhotos', 'block:jobChecklist'];
const APPROVAL_5000 = 'supervisor approval required for commercial jobs over $5,000';
/** How every refusal names the feature that holds the page. */
const HOLDER = '“Compliance layout”';
const OVER = 'job_rg_over';
const BIRCH = 'job_rg_birch';

let browser: Browser;
let guardedLayout = '';
let photoReview1 = '';

async function shot(page: Page, name: string): Promise<void> {
  if (SCREENS !== undefined) await page.screenshot({ path: `${SCREENS}/${name}.png` });
}

const message = (body: unknown): string => String(prop(body, 'message'));

beforeAll(async () => {
  browser = await chromium.launch();
  await startStack(browser, SUITE);
  const registered = await eachform(
    'engineer',
    'contracts',
    'push',
    `${FIELDOPS}/contracts/fieldservice.contract.json`,
    ...APP_ENV,
    '--catalog',
    `${FIELDOPS}/contracts/fieldservice.catalog.json`,
  );
  await eachform('publisher', 'contracts', 'activate', String(registered['digest']), ...APP_ENV);
  await nextGeneration(0);
  // Over $5,000 with verified photos and a checklist, not approved: only the guard stops it.
  await cloneJob(JOB, OVER, 500_001);
  await addVerifiedPhotos(OVER, TENANTS.acme.id, 3, USERS.acmeSupervisor.id);
  await addChecklist(OVER, TENANTS.acme.id, USERS.acmeTech1.id);
  await cloneJob(JOBS.birchCommercialHigh.id, BIRCH, 750_000);
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
});

describe('a provider feature that rearranges the job page and guards completion', () => {
  it('publishes from one plan, and both the layout and the guard take effect', async () => {
    guardedLayout = (await publish(GUARDED_LAYOUT)).artifact;
    const before = await generation();
    await install('tenant-a', 'compliance-layout', guardedLayout, ['jobs.read']);
    await nextGeneration(before);

    const supervisor = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    expect(await cellsBecome(supervisor.page, JOB, LAID_OUT)).toEqual(LAID_OUT);
    await shot(supervisor.page, 'after/app-guarded-layout');
    await supervisor.page.context().close();

    // The same feature's guard: over $5,000 the job needs a supervisor's approval.
    const denied = await completeViaRest(OVER, USERS.acmeTech1.apiToken, stack().appUrl);
    expect([denied.status, message(denied.body)]).toEqual([422, APPROVAL_5000]);
    const approved = await call('POST', `/api/jobs/${OVER}/approval`, {
      token: USERS.acmeSupervisor.apiToken,
      base: stack().appUrl,
    });
    expect(approved.status).toBe(200);
    const done = await completeViaRest(OVER, USERS.acmeTech1.apiToken, stack().appUrl);
    expect(done.status).toBe(200);

    // Another organization has neither the layout nor the guard.
    const birch = await signIn(browser, USERS.birchSupervisor.email, stack().appUrl);
    expect(await cellsBecome(birch.page, JOBS.birchCommercialHigh.id, [])).toEqual([]);
    await birch.page.context().close();
    const free = await completeViaRest(BIRCH, USERS.birchTech1.apiToken, stack().appUrl);
    expect(free.status).toBe(200);
  });

  it('refuses a second layout at install, naming the feature that holds the page', async () => {
    photoReview1 = (await publish(PHOTO_REVIEW_1)).artifact;
    const cli = await stack().cli(
      'publisher',
      installArgs('tenant-a', 'photo-review', photoReview1, ['jobs.read']),
    );
    expect(cli.code).not.toBe(0);
    const said = `${cli.stderr}${cli.stdout}`;

    const owner = await consoleInstallations(browser);
    const cell = await consoleCell(owner, 'tenant-a', 'Photo review');
    await cell.getByRole('button', { name: 'Install' }).click();
    const dialog = owner.getByRole('dialog');
    await dialog.getByRole('radio').first().check();
    await dialog.getByRole('button', { name: 'Install', exact: true }).click();
    const refusal = dialog.getByText(/already rearranges the job page/);
    await refusal.waitFor();
    await shot(owner, 'console-install-refused');
    const shown = (await refusal.textContent()) ?? '';
    await owner.context().close();

    for (const text of [said, shown]) {
      expect(text).toContain(`${HOLDER} already rearranges the job page for this organization`);
      expect(text).toContain(`Install a version of ${HOLDER} without that layout first.`);
    }
    expect(shown).not.toContain('compliance-layout');
  });

  it('refuses to bring a layout back, in the Console’s rollback and Studio’s History', async () => {
    // Tenant B ran Photo review's layout, then its guard-only 2.0.0, then took the page with
    // Compliance layout.
    await install('tenant-b', 'photo-review', photoReview1, ['jobs.read']);
    const second = await publish(PHOTO_REVIEW_2);
    const photoReview2 = second.artifact;
    await install('tenant-b', 'photo-review', photoReview2);
    // Offered to Studio, so the organization sees Photo review's History there.
    await offer('photo-review', second);
    const before = await generation();
    await install('tenant-b', 'compliance-layout', guardedLayout, ['jobs.read']);
    await nextGeneration(before);

    const owner = await consoleInstallations(browser);
    const cell = await consoleCell(owner, 'tenant-b', 'Photo review');
    await cell.getByRole('button', { name: 'Roll back' }).click();
    const dialog = owner.getByRole('dialog');
    await dialog.getByRole('textbox').fill('Bring the photo layout back');
    await dialog.getByRole('button', { name: 'Roll back', exact: true }).click();
    const refusal = dialog.getByText(/already rearranges the job page/);
    await refusal.waitFor();
    await shot(owner, 'console-rollback-refused');
    const rolledBack = (await refusal.textContent()) ?? '';
    await owner.context().close();

    const admin = await signIn(browser, USERS.birchAdmin.email, stack().appUrl);
    await admin.page.setViewportSize({ width: 1440, height: 960 });
    await openStudio(admin.page);
    const restoring = await restore(admin.page, 'photo-review', '1.0.0');
    const problem = restoring.getByTestId('studio-problem');
    await problem.waitFor();
    await shot(admin.page, 'studio-restore-refused');
    const restored = (await problem.textContent()) ?? '';
    await admin.page.context().close();

    expect(rolledBack).toContain(`${HOLDER} already rearranges the job page`);
    // The organization's admin also reads where the layout comes from and how to free the page.
    expect(restored).toContain(`${HOLDER}, from your provider, already rearranges the job page`);
    expect(restored).toContain(`Change the layout in ${HOLDER}`);
    // Nothing moved: tenant B still runs Photo review 2.0.0 and Compliance layout.
    const listed = await eachform('publisher', 'installations', 'list', ...APP_ENV);
    const items = prop(listed, 'installations');
    const tenantB = (Array.isArray(items) ? items : [])
      .filter((item) => prop(item, 'tenant') === 'tenant-b')
      .map((item) => [String(prop(item, 'feature')), prop(item, 'artifact')]);
    expect(Object.fromEntries(tenantB)).toEqual({
      'compliance-layout': guardedLayout,
      'photo-review': photoReview2,
    });
  });
});
