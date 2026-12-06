// ADR-0043: a tenant admin turns one of their organization's own customizations off for their
// team, and on again, with no review. The organization made Loaner tools in Studio (pages, a
// collection, and a layout of FieldOps's job page) and "Our menu" (an arrangement of the main
// menu). Turned off from the job page's own Home, Loaner tools leaves the job page, the menu and
// its pages at once: the supervisor gets FieldOps's job page and a 404, the admin's page behind
// Studio follows in place. Turned off from its History, "Our menu" gives FieldOps's menu back.
// While Loaner tools is off another layout of the job page, "Crew layout", is published, and
// turning Loaner tools on again is refused naming it; the provider cannot turn it on either. The
// Console shows the provider who turned it off, and the audit log records it. With Crew layout
// turned off, Loaner tools comes back from Home with the loan recorded before. Another
// organization sees none of it, and cannot switch it.
//
// Everything is real: management, the build worker, the runtime in managed mode, the built
// reference app with its Studio relay on the scripted adapter, Postgres, S3 and Chromium, on the
// E3-c stack with its own control database. Set E2E_SCREENS to a directory with `before/` and
// `after/` to keep screenshots.
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { JOBS, USERS } from './harness.ts';
import { ORG } from './managed/stack.ts';
import { signIn } from './pages.ts';
import { ASK, featuresOf, relayAs, setPreset, startBlankStack } from './studio-blank/stack.ts';
import { liveInEditor, publishFromEditor, startSomethingNew } from './studio-blank/steps.ts';
import {
  APP_ENV,
  eachform,
  eventually,
  generation,
  installBase,
  nextGeneration,
  prop,
  stack,
  stopStack,
} from './studio-draft-publish/stack.ts';
import { menuEditor, navBecomes, navOrder, openMenuRows } from './studio-navigation/steps.ts';
import { cellsAre, cellsBecome, openPublish, regionEditor } from './studio-regions/steps.ts';
import {
  approveLayout,
  confirmSwitch,
  consoleAsOwner,
  ENV_PATH,
  lendTool,
  navLeads,
  someLayout,
  SUITE,
  switchDialog,
} from './studio-turn-off/steps.ts';
import { customization, editor, goHome, LONG, openStudio } from './studio-ui.ts';

const SCREENS = process.env['E2E_SCREENS'];
const JOB = JOBS.acmeCommercialHigh.id;
const LOANS = `/custom/tool-loans/job-tool-loans?jobId=${JOB}`;
const USUAL = ['Jobs', 'Customers', 'Team', 'Equipment', '[More]'];

let browser: Browser;
let admin: Page;
let loaners = '';
let crew = '';
let arranged: string[] = [];

async function shot(page: Page, name: string, fullPage = false): Promise<void> {
  if (SCREENS !== undefined) await page.screenshot({ path: `${SCREENS}/${name}.png`, fullPage });
}

/** Light, dark and at 390 px, then back to light at desktop width. */
async function shots(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(300); // a dialog rises over 160 ms
  await shot(page, name);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(300); // buttons ease their colors over 120 ms
  await shot(page, `${name}-dark`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  await shot(page, `${name}-phone-dark`);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForTimeout(300);
  await shot(page, `${name}-phone`);
  await page.setViewportSize({ width: 1440, height: 960 });
}

/** Opens the job page, Customize, and Rearrange; picks `home` for the layout and starts. */
async function arrangeInto(home: string): Promise<void> {
  await admin.goto(`/jobs/${JOB}`);
  await admin.getByRole('heading', { level: 1 }).waitFor();
  await admin.getByRole('button', { name: 'Customize' }).click();
  const card = admin.getByTestId('studio-rearrange');
  await card.waitFor(LONG);
  await card.getByRole('button', { name: 'Rearrange' }).click();
  const start = admin.getByTestId('region-start');
  await start.getByRole('radio', { name: home }).check();
  await start.getByRole('button', { name: 'Start arranging' }).click();
  await regionEditor(admin).getByRole('heading', { name: 'Rearrange the job page' }).waitFor(LONG);
}

/** Opens the main menu's editor from the menu itself (More, "Arrange this menu"). */
async function arrangeMenu(): Promise<void> {
  await admin.goto('/jobs');
  await openMenuRows(admin, 'More');
  await admin.getByRole('button', { name: 'Arrange this menu' }).click();
  await menuEditor(admin).getByRole('heading', { name: 'Arrange the main menu' }).waitFor(LONG);
}

/** Saves the region editor's layout (unless it is saved) and publishes it; the provider approves it. */
async function publishLayout(): Promise<void> {
  const arranger = regionEditor(admin);
  const save = arranger.getByTestId('region-save');
  if (await save.isEnabled()) await save.click();
  await arranger
    .getByTestId('region-state')
    .getByText(/^Saved in draft/)
    .waitFor(LONG);
  const dialog = await openPublish(admin);
  await dialog
    .getByTestId('policy-outlook')
    .and(admin.locator('[data-outcome="review"]'))
    .waitFor(LONG);
  await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await approveLayout(browser, admin);
  await liveInEditor(admin);
}

/** The organization's feature as Studio lists it for tenant A's admin. */
async function own(feature: string): Promise<Record<string, unknown> | undefined> {
  return (await featuresOf(USERS.acmeAdmin.email)).find((item) => item['feature'] === feature);
}

beforeAll(async () => {
  browser = await chromium.launch();
  const base = await startBlankStack(browser, SUITE);
  // The organization runs the provider's Equipment management: two pages in the menu.
  const before = await generation();
  await installBase(base);
  await nextGeneration(before);
  await setPreset('recommended');
  ({ page: admin } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl));
  await admin.setViewportSize({ width: 1440, height: 960 });
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
});

describe('ADR-0043: an admin turns their own customizations off and on again', () => {
  it('publishes Loaner tools with a job page layout, and an arrangement of the menu', async () => {
    await openStudio(admin);
    ({ feature: loaners } = await startSomethingNew(admin, ASK.loaners, 'Loaner tools'));
    const before = await generation();
    await publishFromEditor(admin, '1.0.0', 'permit');
    await liveInEditor(admin);
    await nextGeneration(before);
    await lendTool(USERS.acmeSupervisor.email, loaners, JOB, 'Torque wrench');

    // Its layout of the job page: the summary hidden. Layouts are always reviewed.
    await arrangeInto('Loaner tools');
    await regionEditor(admin).getByRole('button', { name: 'Hide Summary' }).click();
    await publishLayout();

    // "Our menu": Equipment first. Only the order changes: Recommended publishes it at once.
    // Opening the menu editor starts "Our menu"; once Studio knows it, the editor opens on it.
    await arrangeMenu();
    await eventually('Our menu', async () =>
      (await featuresOf(USERS.acmeAdmin.email)).some((item) => item['name'] === 'Our menu')
        ? true
        : undefined,
    );
    await arrangeMenu();
    const arranger = menuEditor(admin);
    await arranger.getByRole('button', { name: /^Move Equipment,/ }).focus();
    await admin.keyboard.press('Space');
    await admin.keyboard.press('ArrowUp');
    await admin.keyboard.press('ArrowUp');
    await admin.keyboard.press('Space');
    await arranger.getByTestId('menu-save').click();
    await arranger
      .getByTestId('menu-state')
      .getByText(/^Saved in draft/)
      .waitFor(LONG);
    // Under Recommended a new arrangement is permitted or reviewed; either way it goes live.
    const published = await generation();
    const dialog = await openPublish(admin);
    const outlook = dialog.getByTestId('policy-outlook');
    try {
      await outlook.waitFor(LONG);
    } finally {
      await shot(admin, 'before/studio-menu-publish');
    }
    const outcome = await outlook.getAttribute('data-outcome');
    await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    if (outcome === 'review') await approveLayout(browser, admin, 'How the menu changes');
    await liveInEditor(admin);
    await nextGeneration(published);

    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor.setViewportSize({ width: 1280, height: 900 });
    arranged = await someLayout(supervisor, JOB);
    expect(arranged.length).toBeGreaterThan(0);
    expect(arranged).not.toContain('block:jobSummary');
    await supervisor.goto('/jobs');
    expect((await navLeads(supervisor, ['Jobs', 'Equipment'])).slice(0, 2)).toEqual([
      'Jobs',
      'Equipment',
    ]);
    await shot(supervisor, 'before/app-nav-supervisor');
    await supervisor.goto(LOANS);
    await supervisor.getByText('Torque wrench').waitFor(LONG);
    await shot(supervisor, 'before/app-loans-supervisor');
    await supervisor.context().close();
  });

  it('says plainly what turning off changes, on Home, in light, dark and on a phone', async () => {
    await openStudio(admin);
    const row = customization(admin, loaners);
    await row.getByTestId('turn-off').waitFor();
    await shots(admin, 'before/studio-home');
    const dialog = await switchDialog(admin, row, 'turn-off');
    await dialog.getByRole('heading', { name: 'Turn off Loaner tools for your team?' }).waitFor();
    const said = (await dialog.textContent()) ?? '';
    expect(said).toContain('Your team stops seeing Loaner tools on the job page');
    expect(said).toContain('The job page goes back to FieldOps’s layout.');
    expect(said).toContain('Its records are kept; turning it on again brings everything back.');
    expect(said).not.toMatch(/studio-tenant-|job\.details/);
    await shots(admin, 'before/studio-turn-off-dialog');
    await dialog.getByRole('button', { name: 'Keep it on' }).click();
    await dialog.waitFor({ state: 'hidden' });
  });

  it('turns Loaner tools off from the job page: the page is FieldOps’s again at once', async () => {
    await admin.goto(`/jobs/${JOB}`);
    expect(await cellsAre(admin, arranged)).toEqual(arranged);
    await admin.getByRole('button', { name: 'Customize' }).click();
    const here = admin.getByTestId('studio-on-this-page');
    const row = here.getByTestId(`customization-${loaners}`);
    await row.getByText('Arranges this job page.').waitFor(LONG);
    await shot(admin, 'before/studio-page-home');
    const before = await generation();
    await confirmSwitch(await switchDialog(admin, row, 'turn-off'), 'turn-off');
    // The page behind Studio follows in place, and the row says who turned it off and when.
    expect(await cellsAre(admin, [])).toEqual([]);
    await row.getByTestId('studio-status').getByText('Off', { exact: true }).waitFor(LONG);
    await row.getByText('Arranged this job page before it was turned off.').waitFor();
    await row.getByText(/Turned off by you on /).waitFor();
    await row.getByRole('button', { name: 'Turn Loaner tools on again' }).waitFor();
    expect(await row.getByRole('button', { name: /^Change/ }).count()).toBe(0);
    await shot(admin, 'after/studio-page-home-off');
    await nextGeneration(before);

    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor.setViewportSize({ width: 1280, height: 900 });
    expect(await cellsBecome(supervisor, JOB, [])).toEqual([]);
    await shot(supervisor, 'after/app-job-page-default', true);
    expect((await supervisor.goto('/custom/tool-loans'))?.status()).toBe(404);
    expect((await supervisor.goto(LOANS))?.status()).toBe(404);
    await supervisor.goto('/jobs');
    expect(await navOrder(supervisor)).not.toContain('Loaner tools');
    await supervisor.context().close();
    expect(prop(await own(loaners), 'active', 'turnedOff', 'by')).toBe('tenant');
  });

  it('turns "Our menu" off from its History: FieldOps’s menu comes back', async () => {
    await admin.goto('/jobs');
    expect((await navOrder(admin)).slice(0, 2)).toEqual(['Jobs', 'Equipment']);
    await openStudio(admin);
    await admin.getByRole('button', { name: 'History of Our menu' }).click();
    const history = admin.getByTestId('studio-history');
    await history.getByRole('heading', { name: 'History of Our menu' }).waitFor();
    const dialog = await switchDialog(admin, history, 'turn-off');
    expect(await dialog.textContent()).toContain('The main menu goes back to FieldOps’s menu.');
    await shot(admin, 'after/studio-history-turn-off-dialog');
    const before = await generation();
    await confirmSwitch(dialog, 'turn-off');
    // The admin's own menu follows in place.
    expect(await navBecomes(admin, [...USUAL, 'Customize'])).toEqual([...USUAL, 'Customize']);
    await history
      .getByTestId('studio-off')
      .getByText(/^You turned this off for your team on /)
      .waitFor(LONG);
    await history.getByTestId('switch').first().getByText('Turned off').waitFor();
    await history.getByText('Off now').waitFor();
    await shot(admin, 'after/studio-history-off');
    await nextGeneration(before);

    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor.setViewportSize({ width: 1280, height: 900 });
    await supervisor.goto('/jobs');
    expect(await navBecomes(supervisor, USUAL, true)).toEqual(USUAL);
    await shot(supervisor, 'after/app-nav-default');
    await supervisor.context().close();
  });

  it('keeps Loaner tools off while another layout holds the job page, naming it', async () => {
    await arrangeInto('A new customization');
    const arranger = regionEditor(admin);
    // The editor of a new customization can remount once Studio learns it, dropping unsaved
    // changes (as the menu's does above): hide Photos until the save sticks.
    await eventually('Crew layout saved', async () => {
      const hide = arranger.getByRole('button', { name: 'Hide Photos' });
      if ((await hide.count()) > 0) await hide.click();
      const save = arranger.getByTestId('region-save');
      if (await save.isEnabled()) await save.click();
      await arranger
        .getByTestId('region-state')
        .getByText(/^Saved in draft/)
        .waitFor({ timeout: 5000 });
      return true;
    });
    await editor(admin).locator('.ef-editor__rename').click(LONG);
    await admin.getByRole('textbox', { name: 'Name' }).fill('Crew layout');
    await admin.getByRole('button', { name: 'Save name' }).click();
    await editor(admin)
      .getByRole('heading', { name: 'Crew layout', exact: true })
      .first()
      .waitFor();
    await publishLayout();
    crew = String(
      prop(
        (await featuresOf(USERS.acmeAdmin.email)).find((item) => item['name'] === 'Crew layout'),
        'feature',
      ),
    );

    await openStudio(admin);
    const dialog = await switchDialog(admin, customization(admin, loaners), 'turn-on');
    await dialog.getByRole('heading', { name: 'Turn Loaner tools on again?' }).waitFor();
    expect(await dialog.textContent()).toContain('which your organization already published');
    await dialog.getByTestId('turn-on-confirm').click();
    const refusal = dialog.getByRole('alert');
    await refusal.waitFor(LONG);
    const said = (await refusal.textContent()) ?? '';
    expect(said).toContain('“Crew layout” already rearranges the job page for your organization');
    expect(said).toContain('Turn “Crew layout” off first');
    expect(said).not.toMatch(/studio-tenant-|job\.details/);
    await shot(admin, 'after/studio-turn-on-refused');
    await dialog.getByRole('button', { name: 'Keep it off' }).click();
    expect(prop(await own(loaners), 'active', 'state')).toBe('disabled');

    // The provider can't turn on what the organization turned off either.
    const provider = await eachform(
      'publisher',
      'enable',
      loaners,
      ...APP_ENV,
      '--tenant',
      'tenant-a',
      '--reason',
      'try',
      '--yes',
    ).then(
      (answer) => JSON.stringify(answer),
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    expect(provider).toContain('turned “Loaner tools” off for their team in Studio');
  });

  it('shows the provider who turned Loaner tools off, and the audit log records it', async () => {
    const owner = await consoleAsOwner(browser);
    await owner.setViewportSize({ width: 1280, height: 900 });
    await owner.goto(`${ENV_PATH}/installations`);
    const by = owner.locator('[data-testid="turned-off-by"][data-by="tenant"]');
    await by.first().waitFor(LONG);
    expect(await by.first().textContent()).toMatch(
      /^Turned off by .+ in Studio .*They turn it on again there\.$/,
    );
    await owner.getByRole('button', { name: 'Keep it off yourself' }).first().waitFor();
    await by.first().scrollIntoViewIfNeeded();
    await shot(owner, 'after/console-installations-off');
    await owner.goto(`/orgs/${ORG}/audit?action=installation.disabled`);
    await owner
      .getByText(/turned off Loaner tools for their team in Studio/)
      .first()
      .waitFor(LONG);
    await owner
      .getByText(/turned off Our menu for their team in Studio/)
      .first()
      .waitFor();
    await shot(owner, 'after/console-audit-off');
    await owner.context().close();
  });

  it('turns Crew layout off and Loaner tools on again from Home: everything comes back', async () => {
    await openStudio(admin);
    await confirmSwitch(
      await switchDialog(admin, customization(admin, crew), 'turn-off'),
      'turn-off',
    );
    await customization(admin, crew)
      .getByTestId('studio-status')
      .getByText('Off', { exact: true })
      .waitFor(LONG);
    await shots(admin, 'after/studio-home-off');
    const before = await generation();
    await confirmSwitch(
      await switchDialog(admin, customization(admin, loaners), 'turn-on'),
      'turn-on',
    );
    await customization(admin, loaners)
      .getByTestId('studio-status')
      .getByText('Live', { exact: true })
      .waitFor(LONG);
    await nextGeneration(before);

    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor.setViewportSize({ width: 1280, height: 900 });
    expect(await cellsBecome(supervisor, JOB, arranged)).toEqual(arranged);
    await shot(supervisor, 'after/app-job-page-on-again', true);
    await supervisor.goto(LOANS);
    await supervisor.getByText('Torque wrench').waitFor(LONG);
    await shot(supervisor, 'after/app-loans-on-again');
    await supervisor.context().close();

    await goHome(admin);
    await admin.getByRole('button', { name: 'History of Loaner tools' }).click();
    const switches = admin.getByTestId('switch');
    await switches.first().waitFor();
    const states = await Promise.all(
      (await switches.all()).map(async (item) => item.getAttribute('data-state')),
    );
    expect(states).toEqual(['enabled', 'disabled']);
    await shot(admin, 'after/studio-history-on-again');
  });

  it('leaves another organization alone, and keeps it out', async () => {
    const birch = await signIn(browser, USERS.birchSupervisor.email, stack().appUrl);
    expect(await cellsBecome(birch.page, JOBS.birchCommercialHigh.id, [])).toEqual([]);
    await birch.page.goto('/jobs');
    expect(await navOrder(birch.page)).toEqual(['Jobs', 'Customers', 'Team']);
    await birch.page.context().close();

    const digest = String(prop(await own(loaners), 'active', 'artifactDigest'));
    for (const action of ['turn-off', 'turn-on']) {
      // oxlint-disable-next-line no-await-in-loop -- two requests
      const answer = await relayAs(
        USERS.birchAdmin.email,
        'POST',
        `features/${loaners}/${action}`,
        {
          expectedArtifactDigest: digest,
        },
      );
      expect(answer.status).toBe(404);
    }
    expect(prop(await own(loaners), 'active', 'state')).toBe('enabled');
    const listed = await featuresOf(USERS.birchAdmin.email);
    expect(listed.map((item) => String(item['feature']))).not.toContain(loaners);
  });
});
