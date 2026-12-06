import { expect, inject, test } from 'vitest';

import { openPage, useBrowser } from './browser.ts';

const origin = inject('siteOrigin');
const browser = useBrowser();

test('without JavaScript the home page still shows a complete demo example', async () => {
  const { page, problems, close } = await openPage(browser(), origin, {
    javaScriptEnabled: false,
  });
  await page.goto(origin);
  const demo = await page.locator('#demo').innerText();
  expect(demo).toContain('Add an equipment tracker with serial numbers');
  expect(demo).toContain('Proposed feature');
  expect(demo).toContain('RTU-4410');
  expect(demo).toContain('Concept demo');
  expect(problems).toEqual([]);
  await close();
});

test('without JavaScript every code example is shown, each labelled', async () => {
  const { page, close } = await openPage(browser(), origin, { javaScriptEnabled: false });
  await page.goto(`${origin}/developers/`);
  const panels = page.locator('[data-panel]');
  expect(await panels.count()).toBe(5);
  const visible = await Promise.all((await panels.all()).map((panel) => panel.isVisible()));
  expect(visible).toEqual([true, true, true, true, true]);
  expect(await page.locator('[role="tablist"]').isVisible()).toBe(false);
  expect(await page.locator('[data-panel]').last().innerText()).toContain(
    'Studio opens as a drawer on any page',
  );
  // Every example is real code now: none carries the illustrative hatch.
  expect(await page.locator('[data-panel].hatch').count()).toBe(0);
  await close();
});

test('with JavaScript the code examples become tabs', async () => {
  const { page, problems, close } = await openPage(browser(), origin);
  await page.goto(`${origin}/developers/`);
  const tabs = page.getByRole('tab');
  expect(await tabs.count()).toBe(5);
  expect(await page.getByRole('tabpanel').count()).toBe(1);
  await tabs.nth(4).click();
  expect(await page.getByRole('tabpanel').innerText()).toContain('EachformStudioDrawer');
  await tabs.nth(4).press('ArrowRight');
  expect(await tabs.nth(0).getAttribute('aria-selected')).toBe('true');
  expect(problems).toEqual([]);
  await close();
});
