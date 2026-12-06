// M5′ rehearsal (adaptive experience plan §14): the owner's breadth run, end to end with the
// scripted model, on the same frozen stack `scripts/m5.sh up` gives the owner (src/m5/stack.ts):
// from a blank Studio, the five named features (installation compliance, equipment, quality
// scoring, issue tracking, team workspace); changes the policy routes to review, approved in the
// Console (an inspection action, a board's drag); a breaking change and a completion rule Studio
// refuses with the reason; one rollback; and the E6-x job-page reshape on the frozen host
// (trusted fixture, another tenant unaffected, the default back when disabled). The
// frozen parts are re-measured after every feature, and the report (docs/m5/rehearsal/report.md)
// comes from the recorder, as the owner's will.
//
// Everything is real: management (signing, queue, scheduler), the build worker (Docker), the
// runtime in managed mode, the built reference app with Studio, Postgres, S3 and Chromium. Own
// control database (eachform_control_e2e_m5).
import { mkdirSync, writeFileSync } from 'node:fs';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { JOBS, USERS } from './harness.ts';
import { REHEARSAL_FINDINGS } from './m5/findings.ts';
import { appendCheck, recordFreeze } from './m5/freeze-record.ts';
import { changedParts, partDigests, type PartDigests } from './m5/freeze.ts';
import { makeReport } from './m5/make-report.ts';
import {
  approveInConsole,
  changeFeature,
  regionCells,
  regionCellsBecome,
  waitingRequest,
} from './m5/rehearsal.ts';
import { ASK, NAMES, rehearsalSteps } from './m5/script.ts';
import { disableReshape, installReshape, providerSetup, type ProviderSetup } from './m5/setup.ts';
import { generation, nextGeneration, startM5Stack, type M5Stack } from './m5/stack.ts';
import { REPO } from './managed/stack.ts';
import { openJob, signIn } from './pages.ts';
import { liveInEditor, publishFromEditor, startSomethingNew } from './studio-blank/steps.ts';
import { editor, goHome, LONG, openStudio, send } from './studio-ui.ts';

const DIR = `${REPO}target/e2e-managed-m5`;
const OUT = `${REPO}docs/m5/rehearsal`;
const CHECKS = `${DIR}/frozen-checks.jsonl`;
const SHOTS = process.env['E2E_M5_SHOTS'];

let browser: Browser;
let m5: M5Stack;
let setup: ProviderSetup;
let frozen: PartDigests;
let admin: Page;
const created: Record<string, string> = {};

async function shoot(page: Page, name: string): Promise<void> {
  if (SHOTS === undefined) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

/** The frozen parts changed since the freeze, recorded for the report (expected: none). */
async function frozenChanges(): Promise<readonly string[]> {
  return (await appendCheck(CHECKS, frozen)).changed;
}

/** Starts a feature from Home, publishes it and, in policy, waits until it is live. */
async function makeFeature(key: keyof typeof NAMES, outlook: 'permit' | 'review'): Promise<void> {
  const started = await startSomethingNew(admin, ASK[key], NAMES[key]);
  created[key] = started.feature;
  await admin.getByTestId('authoring-preview').waitFor();
  await shoot(admin, `${key}-draft`);
  const before = await featureLinks();
  await publishFromEditor(admin, '1.0.0', outlook);
  if (outlook !== 'permit') return;
  await liveInEditor(admin);
  // The header lists the new feature's page without a reload (Studio tells the host).
  await expect.poll(async () => (await featureLinks()).size, LONG).toBeGreaterThan(before.size);
}

/** The feature pages FieldOps' header links to, beside Jobs or under More. */
async function featureLinks(): Promise<ReadonlySet<string>> {
  const links = await admin.locator('nav[aria-label="Main"] a[href^="/custom/"]').all();
  const hrefs = await Promise.all(
    links.map(async (link) => (await link.getAttribute('href')) ?? ''),
  );
  return new Set(hrefs);
}

beforeAll(async () => {
  const adminUrl = process.env['E2E_CONTROL_ADMIN_URL'];
  const appDatabaseUrl = process.env['DATABASE_URL'];
  if (!adminUrl || !appDatabaseUrl) throw new Error('run through `mise run e2e:managed`');
  browser = await chromium.launch();
  mkdirSync(DIR, { recursive: true });
  const script = `${REPO}target/e2e-m5-script.json`;
  writeFileSync(script, JSON.stringify({ script: 1, steps: rehearsalSteps() }));
  const model = { kind: 'scripted', model: 'scripted', script } as const;
  m5 = await startM5Stack(browser, {
    dir: DIR,
    controlDatabase: 'eachform_control_e2e_m5',
    controlAdminUrl: adminUrl,
    appDatabaseUrl,
    model,
    echo: process.env['E2E_VERBOSE'] === '1',
  });
  setup = await providerSetup(m5.cli, m5.file.runtimeUrl, `${DIR}/provider`);
  const manifest = await recordFreeze({
    purpose: 'rehearsal',
    stack: m5.file,
    setup,
    model,
    out: `${OUT}/freeze.md`,
  });
  frozen = manifest.parts;
  ({ page: admin } = await signIn(browser, USERS.acmeAdmin.email, m5.file.appUrl));
  await openStudio(admin);
});

afterEach(async ({ task }) => {
  if (task.result?.state === 'fail' && admin !== undefined) {
    await shoot(admin, `failed-${task.name.replaceAll(/[^a-z0-9]+/gi, '-').slice(0, 60)}`);
    // Leave no dialog open over the next step.
    await admin.keyboard.press('Escape').catch(() => undefined);
  }
});

afterAll(async () => {
  await browser?.close();
  await m5?.stop();
});

describe('M5′ rehearsal', () => {
  it('starts from a blank Studio under Recommended, with addInternalNote switched on', async () => {
    expect(setup.policy).toMatchObject({
      preset: 'recommended',
      noReviewActions: ['jobs.addInternalNote'],
    });
    // Nothing installed, nothing offered: Home asks for something new.
    await admin.getByLabel('What should your new feature do?').waitFor();
    expect(await admin.locator('[data-testid^="template-"]').count()).toBe(0);
    expect(await admin.locator('[data-testid^="customization-"]').count()).toBe(0);
    await shoot(admin, 'blank-home');
  });

  it.each([['equipment'], ['issues'], ['quality'], ['team']] as const)(
    '%s: from blank to live with no provider action',
    async (key) => {
      await makeFeature(key, 'permit');
      expect(await frozenChanges()).toEqual([]);
    },
  );

  it('installation compliance uses jobs.recordInspection: reviewed, approved in the Console', async () => {
    await makeFeature('compliance', 'review');
    await admin
      .getByTestId('draft-status')
      .getByText('Waiting for FieldOps review.', { exact: false })
      .waitFor(LONG);
    const request = await waitingRequest(m5.cli, 'publish');
    const before = await generation(m5.file.runtimeUrl);
    await approveInConsole(browser, m5.file.managementUrl, m5.cli, request);
    await nextGeneration(m5.file.runtimeUrl, before);
    await liveInEditor(admin);
    expect(await frozenChanges()).toEqual([]);
  });

  it('members use the features in the app', async () => {
    const { page } = await signIn(browser, USERS.acmeSupervisor.email, m5.file.appUrl);
    const nav = page.getByRole('navigation', { name: 'Main' });
    const more = nav.getByRole('button', { name: 'More' });
    // Seven feature pages: a few short ones beside Jobs, the rest under More (one row).
    expect(await nav.getByRole('link').count()).toBeLessThanOrEqual(4);
    const header = await page.locator('header > div').boundingBox();
    expect(header?.height ?? 0).toBeLessThan(80);
    await shoot(page, 'member-nav');
    /** The page's link, opening More when it is under it. */
    const linkTo = async (label: string) => {
      const link = nav.getByRole('link', { name: label, exact: true });
      if ((await link.count()) === 0 && (await more.getAttribute('aria-expanded')) !== 'true') {
        await more.click();
      }
      return link;
    };
    for (const label of [
      'Equipment',
      'Issue queue',
      'Quality reviews',
      'Crew workspace',
      'Outstanding inspections',
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one link at a time
      await (await linkTo(label)).waitFor();
    }
    await shoot(page, 'member-nav-more');
    // Escape closes it and puts focus back on More; the keyboard opens it again.
    await page.keyboard.press('Escape');
    expect(await more.getAttribute('aria-expanded')).toBe('false');
    expect(await page.evaluate('document.activeElement?.getAttribute("aria-expanded")')).toBe(
      'false',
    );
    await page.keyboard.press('Enter');
    expect(await more.getAttribute('aria-expanded')).toBe('true');
    await page.keyboard.press('Escape');

    expect(await (await linkTo('Crew workspace')).count()).toBe(1);
    await (await linkTo('Quality reviews')).click();
    await page.getByRole('heading', { name: 'Quality reviews' }).first().waitFor();
    await shoot(page, 'member-quality');
    await (await linkTo('Crew workspace')).click();
    await page.getByRole('heading', { name: 'Crew workspace' }).first().waitFor();
    await shoot(page, 'member-crew');
    // A phone: Jobs and Menu, everything else under Menu.
    await page.setViewportSize({ width: 390, height: 844 });
    const phoneMenu = nav.getByRole('button', { name: 'Menu' });
    await phoneMenu.click();
    await nav.getByRole('link', { name: 'Equipment', exact: true }).waitFor();
    // The open menu stays within the phone's width (no sideways scrolling).
    expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390);
    await shoot(page, 'member-nav-390');
    await page.context().close();
  });

  it('a page opened from another has a way back, and a refused save says why', async () => {
    const { page } = await signIn(browser, USERS.acmeSupervisor.email, m5.file.appUrl);
    // Job quality is opened only from Quality reviews' list: it lives under it (ADR-0039), its
    // old flat URL moves there and its breadcrumbs are the way back.
    await page.goto(`/custom/job-quality?jobId=${JOBS.acmeCompleted.id}`);
    await page.waitForURL(`**/custom/quality-reviews/job-quality?jobId=${JOBS.acmeCompleted.id}`);
    const back = page
      .getByRole('navigation', { name: 'Breadcrumb' })
      .getByRole('link', { name: 'Quality reviews', exact: true });
    await back.waitFor();
    expect(await back.count()).toBe(1);
    // A completed job's records are read-only (the host's rule): FieldOps says so by the form.
    const form = page.locator('form').filter({ hasText: 'Save review' });
    for (const label of ['Workmanship (0–5)', 'Cleanliness (0–5)', 'Communication (0–5)']) {
      // oxlint-disable-next-line no-await-in-loop -- one field at a time
      await form.getByLabel(label).fill('4');
    }
    await form.getByLabel('Outcome').selectOption({ index: 1 });
    await form.getByRole('button', { name: 'Save review' }).click();
    await page.getByText('This job is completed, so nothing new can be added to it.').waitFor();
    await shoot(page, 'child-page-refused');
    await back.click();
    await page.getByRole('heading', { name: 'Quality reviews' }).first().waitFor();
    await page.context().close();
  });

  it('issue tracking gains a board in a second turn: dragging is new, so FieldOps reviews it', async () => {
    // Recommended has no rule for a new record operation (the board's drag is a transition).
    // Home: the published conversation is closed, so it is not a draft in progress.
    await goHome(admin);
    const row = admin.getByTestId(`customization-${created['issues']}`);
    await row.getByRole('button', { name: `Change ${NAMES.issues}`, exact: true }).waitFor(LONG);
    expect(await row.getByText('You have a draft in progress.').count()).toBe(0);
    await shoot(admin, 'home-after-publish');
    await changeFeature(admin, NAMES.issues);
    await send(admin, ASK.board, 'draft');
    await publishFromEditor(admin, '1.1.0', 'review');
    const request = await waitingRequest(m5.cli, 'publish');
    const before = await generation(m5.file.runtimeUrl);
    await approveInConsole(browser, m5.file.managementUrl, m5.cli, request);
    await nextGeneration(m5.file.runtimeUrl, before);
    await liveInEditor(admin);
    expect(await frozenChanges()).toEqual([]);
  });

  it('a completion rule on installation compliance: Studio says it cannot build one', async () => {
    // The draft fails the engine's final check (guards are refused), so nothing changes.
    await changeFeature(admin, NAMES.compliance);
    await send(admin, ASK.guard, 'invalid');
    const said = editor(admin).getByTestId('authoring-turn').last();
    await said
      .getByText('Studio can’t add rules that block an action in the app yet.', { exact: false })
      .waitFor();
    await said.getByText('Ask FieldOps to add this rule for you', { exact: false }).waitFor();
    // Said once, in plain words: no checker lines under it.
    expect(await said.locator('.ef-turn__details li').count()).toBe(0);
    expect(await said.getAttribute('data-kind')).toBe('invalid');
    await shoot(admin, 'compliance-guard-refused');
    expect(await frozenChanges()).toEqual([]);
  });

  it('equipment: a retitle goes live, then a restore of 1.0.0 brings the old title back', async () => {
    await changeFeature(admin, NAMES.equipment);
    await send(admin, ASK.retitle, 'draft');
    await publishFromEditor(admin, '1.1.0', 'permit');
    await liveInEditor(admin);
    await goHome(admin);
    await admin.getByRole('button', { name: `History of ${NAMES.equipment}` }).click();
    await admin.getByRole('button', { name: 'Restore 1.0.0' }).first().click();
    const dialog = admin.getByTestId('restore-dialog');
    await dialog.getByRole('button', { name: 'Restore 1.0.0' }).click();
    await shoot(admin, 'equipment-restore');
    await goHome(admin);
    await admin
      .getByTestId(`customization-${created['equipment']}`)
      .getByText(/^Version 1\.0\.0/)
      .waitFor(LONG);
    expect(await frozenChanges()).toEqual([]);
  });

  it('equipment: a required asset tag is a breaking change, refused with the reason', async () => {
    // Studio's storage rules refuse it on the published collection, before any publish.
    await changeFeature(admin, NAMES.equipment);
    await send(admin, ASK.breaking, 'unsupported');
    await editor(admin)
      .getByTestId('authoring-turn')
      .last()
      .getByText('can’t become required on saved records', { exact: false })
      .waitFor();
    await shoot(admin, 'equipment-breaking-refused');
    expect(await frozenChanges()).toEqual([]);
  });

  it('reshapes the job page for tenant A only, and falls back when disabled', async () => {
    const reshaped = ['block:jobChecklist', 'content', 'block:jobPhotos'];
    await installReshape(m5.cli, setup.reshape.artifact);
    const acme = await signIn(browser, USERS.acmeSupervisor.email, m5.file.appUrl);
    expect(await regionCellsBecome(acme.page, JOBS.acmeCommercialHigh.id, reshaped)).toEqual(
      reshaped,
    );
    await shoot(acme.page, 'reshape-tenant-a');
    const birch = await signIn(browser, USERS.birchSupervisor.email, m5.file.appUrl);
    await openJob(birch.page, JOBS.birchCommercialHigh.id);
    expect(await regionCells(birch.page)).toEqual([]);
    await birch.page.context().close();

    await disableReshape(m5.cli);
    expect(await regionCellsBecome(acme.page, JOBS.acmeCommercialHigh.id, [])).toEqual([]);
    await acme.page.getByRole('heading', { name: 'Details' }).first().waitFor();
    await shoot(acme.page, 'reshape-disabled');
    await acme.page.context().close();
    expect(await frozenChanges()).toEqual([]);
  });

  it('the recorder derives every §14 metric from the records', async () => {
    const metrics = await makeReport({
      title: 'M5′ rehearsal report (scripted model)',
      controlDatabaseUrl: m5.stack.config.controlDatabaseUrl,
      freezeFile: `${OUT}/freeze.md`,
      checksFile: CHECKS,
      managementUrl: undefined,
      out: `${OUT}/report.md`,
      sealFile: `${DIR}/no-seal.json`,
      openedFile: `${DIR}/no-opened.json`,
      notes: REHEARSAL_FINDINGS,
    });
    const byName = Object.fromEntries(metrics.features.map((m) => [m.feature.name, m]));
    expect(Object.keys(byName).toSorted()).toEqual(Object.values(NAMES).toSorted());
    for (const m of metrics.features) {
      expect({ feature: m.feature.name, actions: m.inPolicyProviderActions }).toEqual({
        feature: m.feature.name,
        actions: [],
      });
      expect(m.hostChanges).toEqual([]);
      expect(m.previewSeconds).toBeLessThanOrEqual(60);
      expect(m.liveSeconds).toBeLessThanOrEqual(15 * 60);
      expect(m.adminTurns).toBeGreaterThanOrEqual(1);
    }
    for (const name of [NAMES.compliance, NAMES.issues]) {
      expect(byName[name]?.reviewActions.map((e) => e.action)).toContain('publication.approved');
    }
    expect(byName[NAMES.equipment]?.publications.map((p) => p.kind)).toContain('rollback');
    expect(byName[NAMES.equipment]?.refusals.map((r) => r.asked)).toEqual([ASK.breaking]);
    expect(byName[NAMES.compliance]?.refusals.map((r) => r.asked)).toEqual([ASK.guard]);
    expect(metrics.policyChanges).toEqual([]);
    expect(metrics.contractChanges).toEqual([]);
    expect(changedParts(frozen, await partDigests())).toEqual([]);
  });
});
