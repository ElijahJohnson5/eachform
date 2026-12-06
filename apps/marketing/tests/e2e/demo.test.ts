import type { Page } from 'playwright';
import { afterEach, beforeEach, describe, expect, inject, test } from 'vitest';

import { VIEWPORTS, openPage, useBrowser, type TrackedPage } from './browser.ts';

const origin = inject('siteOrigin');
const browser = useBrowser();

let tracked: TrackedPage;
let page: Page;

async function openDemo(options = {}) {
  tracked = await openPage(browser(), origin, options);
  page = tracked.page;
  await page.goto(`${origin}/#demo`, { waitUntil: 'networkidle' });
  // Hydrated once the island has no `ssr` attribute left.
  await page.waitForSelector('astro-island:not([ssr])');
}

const demo = () => page.locator('.fieldops-demo');
const panel = () => demo().getByRole('tabpanel');
const status = () => page.locator('.fieldops-demo output');

afterEach(async () => {
  const { problems } = tracked;
  await tracked.close();
  if (problems.length > 0) throw new Error(`page problems:\n${problems.join('\n')}`);
});

describe('scenario tabs', () => {
  beforeEach(() => openDemo());

  test('switch with the mouse and the arrow keys', async () => {
    const tabs = demo().getByRole('tab');
    await expect(tabs.allInnerTexts()).resolves.toEqual([
      'Equipment tracker',
      'Issue board',
      'Installation compliance',
    ]);
    expect(await tabs.nth(0).getAttribute('aria-selected')).toBe('true');

    await tabs.nth(0).focus();
    await page.keyboard.press('ArrowRight');
    expect(await tabs.nth(1).getAttribute('aria-selected')).toBe('true');
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Issue board');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    expect(await tabs.nth(2).getAttribute('aria-selected')).toBe('true');
    await page.keyboard.press('Home');
    expect(await tabs.nth(0).getAttribute('aria-selected')).toBe('true');

    await tabs.nth(2).click();
    expect(await panel().getByRole('heading', { name: 'Inspections', exact: true }).count()).toBe(
      1,
    );
    expect(await status().innerText()).toContain('Installation compliance example');
  });

  test('an in-policy publish goes live, simulated and labelled; reset restores the draft', async () => {
    expect(await panel().innerText()).toContain(
      'FieldOps’s rules let this change go live right away.',
    );
    await page.getByRole('button', { name: 'Publish to Northwind HVAC' }).click();
    await panel().getByText('Live (simulated)', { exact: true }).first().waitFor();
    expect(await panel().innerText()).toContain('nothing was generated, installed or published');
    expect(await status().innerText()).toContain('Nothing was generated or installed');

    await page.getByRole('button', { name: 'Reset example' }).click();
    expect(await page.getByRole('button', { name: 'Publish to Northwind HVAC' }).count()).toBe(1);
    expect(await panel().innerText()).toContain('Draft with sample data');
  });

  test('a publish outside the policy waits for the provider’s review', async () => {
    await demo().getByRole('tab', { name: 'Issue board' }).click();
    expect(await panel().innerText()).toContain(
      'FieldOps reviews this change before it goes live.',
    );
    await page.getByRole('button', { name: 'Publish to Harbor Electric' }).click();
    await panel().getByText('Sent to FieldOps for review (simulated)', { exact: true }).waitFor();
    expect(await panel().innerText()).toContain('Waiting for FieldOps’s review (simulated).');
    expect(await panel().innerText()).not.toContain('Live (simulated)');
    expect(await status().innerText()).toContain('Sent to FieldOps for review');
  });
});

describe('equipment tracker', () => {
  beforeEach(() => openDemo());

  test('selects, edits and filters records in memory', async () => {
    await panel().getByRole('button', { name: 'CH-2093' }).click();
    const detail = panel().getByRole('region', { name: 'Equipment CH-2093' });
    expect(await detail.innerText()).toContain('Trane CGAM chiller');

    await detail.getByLabel('Next service').fill('2026-12-20');
    await detail.getByLabel('Notes').fill('Compressor noise reported.');
    const row = panel().getByRole('row', { name: /CH-2093/ });
    expect(await row.innerText()).toContain('Dec 20, 2026');
    expect(await row.innerText()).toContain('Due in 17 days');

    await panel().getByLabel('Due for service within 30 days').check();
    // RTU-4410 (Dec 12), RTU-4417 (overdue), RTU-4425 (Dec 30) and the edited CH-2093.
    expect(await panel().getByRole('row').count()).toBe(1 + 4);
    expect(await status().innerText()).toContain('within 30 days');

    // Switching away and back starts from the sample data again.
    await demo().getByRole('tab', { name: 'Issue board' }).click();
    await demo().getByRole('tab', { name: 'Equipment tracker' }).click();
    expect(
      await panel()
        .getByRole('row', { name: /CH-2093/ })
        .innerText(),
    ).toContain('Jan 28, 2027');
  });
});

const column = (name: string) => panel().getByRole('region', { name: new RegExp(`^${name} \\(`) });
const tile = (name: string) => panel().locator('dt', { hasText: name }).locator('+ dd');

describe('issue board', () => {
  beforeEach(async () => {
    await openDemo();
    await demo().getByRole('tab', { name: 'Issue board' }).click();
  });

  test('moves cards only by the viewer’s granted transitions, and the tiles follow', async () => {
    expect(await tile('Open issues').innerText()).toBe('4');
    expect(await tile('Urgent and not resolved').innerText()).toBe('2');

    await panel()
      .getByRole('button', { name: 'Move “Charger bay 3 shows a ground fault” to Resolved' })
      .click();
    expect(await column('Resolved').innerText()).toContain('Charger bay 3 shows a ground fault');
    expect(await tile('Open issues').innerText()).toBe('3');
    expect(await tile('Urgent and not resolved').innerText()).toBe('1');
    expect(await status().innerText()).toContain('moved to Resolved');

    await panel().getByLabel('Viewing as').selectOption('dispatcher');
    expect(
      await panel()
        .getByRole('button', { name: /to Resolved$/ })
        .count(),
    ).toBe(0);
    expect(await column('In progress').innerText()).toContain('Only supervisors resolve.');

    await panel()
      .getByRole('button', { name: 'Move “Breaker trips when the dryer runs” to In progress' })
      .click();
    expect(await column('In progress').innerText()).toContain('Breaker trips when the dryer runs');
    expect(await tile('Open issues').innerText()).toBe('3');
  });
});

describe('installation compliance', () => {
  beforeEach(async () => {
    await openDemo();
    await demo().getByRole('tab', { name: 'Installation compliance' }).click();
  });

  test('Studio says it can’t add the blocking rule, and offers no completion rule', async () => {
    const text = await panel().innerText();
    expect(text).toContain('Studio can’t add rules that block an action in the app yet');
    expect(text).toContain('Completing a job still works as it does today.');
    expect(await panel().getByRole('button', { name: 'Complete job' }).count()).toBe(0);
  });

  test('records inspections through FieldOps’s action until none are waiting', async () => {
    const form = panel().getByRole('region', { name: 'Inspection for J-2207' });
    expect(await form.innerText()).toContain('2 verified photos, from FieldOps');
    await form.getByLabel('Panels secured').check();
    await form.getByLabel('Wiring checked').check();
    await form.getByLabel('Labels applied').check();
    await form.getByRole('button', { name: 'Record inspection' }).click();
    expect(await status().innerText()).toBe(
      'Inspection for J-2207 recorded in FieldOps (simulated).',
    );
    expect(await panel().innerText()).toContain('Checklist complete');
    expect(await panel().getByRole('region', { name: 'Inspection for J-2211' }).count()).toBe(1);

    await panel().getByRole('button', { name: 'Record inspection' }).click();
    expect(await panel().innerText()).toContain('Checklist incomplete');
    await panel().getByRole('button', { name: 'Record inspection' }).click();
    expect(await panel().innerText()).toContain(
      'No commercial jobs are waiting for an inspection.',
    );
  });
});

test('on a phone the conversation comes before the preview', async () => {
  await openDemo({ viewport: VIEWPORTS.mobile });
  const studioTop = await panel()
    .getByRole('region', { name: 'Eachform Studio (scripted)' })
    .evaluate((node) => node.getBoundingClientRect().top);
  const previewTop = await panel()
    .getByRole('heading', { name: 'Equipment' })
    .evaluate((node) => node.getBoundingClientRect().top);
  expect(studioTop).toBeLessThan(previewTop);
});
