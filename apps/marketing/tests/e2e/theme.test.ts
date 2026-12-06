/* oxlint-disable eslint/no-await-in-loop -- one page, and one screenshot, at a time */
import { expect, inject, test } from 'vitest';

import { openPage, useBrowser } from './browser.ts';

const origin = inject('siteOrigin');
const browser = useBrowser();

const background = () => getComputedStyle(document.documentElement).backgroundColor;
const LIGHT = 'rgb(243, 244, 247)';
const DARK = 'rgb(15, 18, 32)';

test('the site follows the system theme until the visitor picks one', async () => {
  const { page, problems, close } = await openPage(browser(), origin, { colorScheme: 'dark' });
  await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
  expect(await page.evaluate(background)).toBe(DARK);
  const header = page.getByRole('banner').getByRole('group', { name: 'Theme' });
  await expect.poll(() => header.isVisible()).toBe(true);
  expect(
    await header.getByRole('button', { name: 'Use the system theme' }).getAttribute('aria-pressed'),
  ).toBe('true');

  await header.getByRole('button', { name: 'Light theme' }).click();
  expect(await page.evaluate(background)).toBe(LIGHT);
  expect(
    await header.getByRole('button', { name: 'Light theme' }).getAttribute('aria-pressed'),
  ).toBe('true');

  // The choice holds on the next page, from the first paint (the inline script in the head).
  await page.goto(`${origin}/product/`, { waitUntil: 'commit' });
  await page.waitForSelector('body');
  expect(await page.evaluate(() => document.documentElement.className)).toContain('light');
  expect(await page.evaluate(background)).toBe(LIGHT);

  await page.getByRole('banner').getByRole('button', { name: 'Use the system theme' }).click();
  expect(await page.evaluate(background)).toBe(DARK);
  expect(await page.evaluate(() => localStorage.getItem('eachform-theme'))).toBeNull();
  expect(problems).toEqual([]);
  await close();
});

test('dark mode swaps in the dark product screenshot where there is one', async () => {
  const { page, close } = await openPage(browser(), origin, { colorScheme: 'dark' });
  await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
  const menu = page.locator('#reshape img');
  expect(
    await menu.evaluateAll((images) => images.map((image) => image.checkVisibility())),
  ).toEqual([false, true]);
  await page.getByRole('banner').getByRole('button', { name: 'Light theme' }).click();
  expect(
    await menu.evaluateAll((images) => images.map((image) => image.checkVisibility())),
  ).toEqual([true, false]);
  await close();
});

test('every product screenshot loads, with a description', async () => {
  const { page, problems, close } = await openPage(browser(), origin);
  for (const path of ['/', '/product/']) {
    await page.goto(origin + path, { waitUntil: 'networkidle' });
    const images = page.locator('.shot img:visible');
    expect(await images.count()).toBeGreaterThan(1);
    for (const image of await images.all()) {
      await image.scrollIntoViewIfNeeded();
      await expect
        .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
        .toBeGreaterThan(0);
      expect((await image.getAttribute('alt'))?.length).toBeGreaterThan(40);
    }
  }
  expect(problems).toEqual([]);
  await close();
});

test('without JavaScript the theme switch stays hidden and the system theme applies', async () => {
  const { page, close } = await openPage(browser(), origin, {
    javaScriptEnabled: false,
    colorScheme: 'dark',
  });
  await page.goto(`${origin}/`);
  expect(await page.getByRole('group', { name: 'Theme' }).count()).toBe(0);
  expect(await page.evaluate(background)).toBe(DARK);
  await close();
});
