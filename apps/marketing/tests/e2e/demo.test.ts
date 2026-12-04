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
      'Installation compliance',
      'Team workspace',
    ]);
    expect(await tabs.nth(0).getAttribute('aria-selected')).toBe('true');

    await tabs.nth(0).focus();
    await page.keyboard.press('ArrowRight');
    expect(await tabs.nth(1).getAttribute('aria-selected')).toBe('true');
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe(
      'Installation compliance',
    );
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    expect(await tabs.nth(2).getAttribute('aria-selected')).toBe('true');
    await page.keyboard.press('Home');
    expect(await tabs.nth(0).getAttribute('aria-selected')).toBe('true');

    await tabs.nth(2).click();
    expect(await panel().getByRole('heading', { name: 'Install team' }).count()).toBe(1);
    expect(await status().innerText()).toContain('Team workspace example');
  });

  test('publish is simulated, labelled, and reset restores the preview', async () => {
    await page.getByRole('button', { name: 'Publish to Northwind HVAC' }).click();
    await panel().getByText('Published (simulated)', { exact: true }).first().waitFor();
    expect(await panel().innerText()).toContain('nothing was generated, installed or published');
    expect(await status().innerText()).toContain('Nothing was generated or installed');

    await page.getByRole('button', { name: 'Reset example' }).click();
    expect(await page.getByRole('button', { name: 'Publish to Northwind HVAC' }).count()).toBe(1);
    expect(await panel().innerText()).toContain('Preview with sample data');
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
    await demo().getByRole('tab', { name: 'Team workspace' }).click();
    await demo().getByRole('tab', { name: 'Equipment tracker' }).click();
    expect(
      await panel()
        .getByRole('row', { name: /CH-2093/ })
        .innerText(),
    ).toContain('Jan 28, 2027');
  });
});

const complete = () => panel().getByRole('button', { name: 'Complete job' }).click();
const outcome = () => panel().getByText(/FieldOps didn’t complete the job|Job completed/);

describe('installation compliance', () => {
  beforeEach(async () => {
    await openDemo();
    await demo().getByRole('tab', { name: 'Installation compliance' }).click();
  });

  test('blocks a commercial job over $5,000 until every requirement is met', async () => {
    await complete();
    const blocked = await panel().innerText();
    expect(blocked).toContain('Finish the inspection checklist.');
    expect(blocked).toContain('Verify 1 more photo (2 of 3 verified).');
    expect(blocked).toContain('Get supervisor approval');
    expect(await status().innerText()).toContain('Completion blocked.');

    await panel().getByLabel('Labels applied').check();
    await panel().getByRole('button', { name: 'Inverter photo verified' }).click();
    await complete();
    const remaining = await panel().innerText();
    expect(remaining).not.toContain('Finish the inspection checklist.');
    expect(remaining).not.toContain('more photo');
    expect(remaining).toContain('Get supervisor approval');

    await panel()
      .getByLabel(/Supervisor approved/)
      .check();
    await complete();
    expect(await outcome().innerText()).toBe('Job completed (simulated).');
    expect(await status().innerText()).toBe('Job J-2207 completed (simulated).');
  });

  test('needs no approval at $5,000 or less, and nothing for standard jobs', async () => {
    await panel().getByLabel('Labels applied').check();
    await panel().getByRole('button', { name: 'Inverter photo verified' }).click();
    await panel().getByLabel('Value (USD)').fill('5000');
    await complete();
    expect(await outcome().innerText()).toBe('Job completed (simulated).');

    await panel().getByRole('button', { name: 'Reopen job' }).click();
    await panel().getByLabel('Labels applied').uncheck();
    await panel().getByLabel('Job type').selectOption('standard');
    await complete();
    expect(await outcome().innerText()).toBe('Job completed (simulated).');
  });
});

describe('team workspace', () => {
  beforeEach(async () => {
    await openDemo();
    await demo().getByRole('tab', { name: 'Team workspace' }).click();
  });

  test('filters, flags and keeps handoff notes', async () => {
    await panel().getByRole('radio', { name: 'Due today' }).check({ force: true });
    expect(await panel().getByLabel('Handoff note').count()).toBe(2);

    await panel().getByRole('radio', { name: 'Needs handoff' }).check({ force: true });
    expect(await panel().getByLabel('Handoff note').count()).toBe(2);
    // Unflagged jobs leave this view at once, so always take the first one left.
    const flags = panel().getByRole('checkbox', { name: 'Needs handoff' });
    await flags.first().click();
    await flags.first().click();
    expect(await panel().innerText()).toContain('Nothing is flagged for handoff.');

    await panel().getByRole('radio', { name: 'All open' }).check({ force: true });
    await panel().getByLabel('Handoff note').nth(1).fill('Bay 4 conduit is in.');
    expect(await panel().getByLabel('Handoff note').nth(1).inputValue()).toBe(
      'Bay 4 conduit is in.',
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
