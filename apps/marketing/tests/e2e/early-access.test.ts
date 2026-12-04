import type { Page } from 'playwright';
import { describe, expect, inject, test } from 'vitest';

import { openPage, useBrowser } from './browser.ts';
import { FAKE_FORM_ENDPOINT } from './global-setup.ts';

const origin = inject('siteOrigin');
const formOrigin = inject('formSiteOrigin');
const browser = useBrowser();

async function fillValid(page: Page) {
  await page.getByLabel('Name').fill('Rae Lindqvist');
  await page.getByLabel('Work email').fill('rae@example.test');
  await page.getByLabel('Company').fill('Example Field Co');
  await page.getByLabel('Role').fill('CTO');
  await page
    .getByLabel('What customer-specific functionality is hard to support today?')
    .fill('Customers ask for their own inspection steps and equipment records.');
}

describe('without a configured form service', () => {
  test('the form is disabled and says why; nothing can be submitted', async () => {
    const { page, problems, close } = await openPage(browser(), origin);
    await page.goto(`${origin}/early-access/`);
    expect(await page.locator('[data-form-closed]').innerText()).toContain(
      'Applications aren’t open online yet.',
    );
    expect(await page.getByRole('button', { name: 'Send application' }).isDisabled()).toBe(true);
    expect(await page.getByLabel('Name').isDisabled()).toBe(true);
    expect(await page.locator('form').getAttribute('action')).toBeNull();
    expect(problems).toEqual([]);
    await close();
  });

  test('the privacy page says nothing is collected', async () => {
    const { page, close } = await openPage(browser(), origin);
    await page.goto(`${origin}/privacy/`);
    expect(await page.locator('main').innerText()).toContain(
      'The early-access form isn’t connected, so this site collects nothing you type.',
    );
    await close();
  });
});

const statusText = (page: Page) => page.locator('[data-form-status]').innerText();

async function openForm() {
  const tracked = await openPage(browser(), formOrigin);
  const posts: string[] = [];
  let respond = 200;
  await tracked.page.route(FAKE_FORM_ENDPOINT, async (route) => {
    posts.push(route.request().postData() ?? '');
    await route.fulfill({ status: respond, contentType: 'application/json', body: '{}' });
  });
  await tracked.page.goto(`${formOrigin}/early-access/`, { waitUntil: 'networkidle' });
  const problems = () =>
    tracked.problems.filter(
      (problem) =>
        !problem.startsWith(`external: ${FAKE_FORM_ENDPOINT}`) && !problem.includes('500'),
    );
  return {
    ...tracked,
    posts,
    problems,
    failNext: () => {
      respond = 500;
    },
  };
}

describe('with a form service', () => {
  test('validates in place and points at each problem', async () => {
    const { page, posts, problems, close } = await openForm();
    await page.getByRole('button', { name: 'Send application' }).click();
    expect(await statusText(page)).toContain('Check the 5 highlighted fields');
    expect(await page.getByLabel('Name').getAttribute('aria-invalid')).toBe('true');
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('ea-name');
    expect(await page.locator('#ea-name-error').innerText()).toBe('Fill this in to continue.');

    await page.getByLabel('Work email').fill('not-an-email');
    await page.getByLabel('Product website (optional)').fill('example.test');
    await page
      .getByLabel('What customer-specific functionality is hard to support today?')
      .fill('Too short');
    await page.getByRole('button', { name: 'Send application' }).click();
    expect(await page.locator('#ea-email-error').innerText()).toContain('Enter an email address');
    expect(await page.locator('#ea-website-error').innerText()).toContain('https://');
    expect(await page.locator('#ea-request-error').innerText()).toContain('at least 20');
    expect(posts).toEqual([]);
    expect(problems()).toEqual([]);
    await close();
  });

  test('a failed send keeps the answers and can be retried', async () => {
    const { page, posts, problems, failNext, close } = await openForm();
    await fillValid(page);
    failNext();
    await page.getByRole('button', { name: 'Send application' }).click();
    await page.getByText('Your application wasn’t sent.').waitFor();
    expect(await page.getByLabel('Company').inputValue()).toBe('Example Field Co');
    expect(posts).toHaveLength(1);
    expect(problems()).toEqual([]);
    await close();
  });

  test('a successful send posts the fields and confirms', async () => {
    const { page, posts, problems, close } = await openForm();
    await fillValid(page);
    await page.getByLabel('I’d consider an integration pilot (optional)').check();
    await page.getByRole('button', { name: 'Send application' }).click();
    await page.getByText('Application sent.').waitFor();
    expect(posts).toHaveLength(1);
    const body = posts[0] ?? '';
    for (const value of [
      'Rae Lindqvist',
      'rae@example.test',
      'Example Field Co',
      'pilot_interest',
    ]) {
      expect(body).toContain(value);
    }
    expect(await page.getByLabel('Name').inputValue()).toBe('');
    expect(problems()).toEqual([]);
    await close();
  });

  test('a filled spam trap is dropped without contacting the service', async () => {
    const { page, posts, close } = await openForm();
    await fillValid(page);
    await page.locator('#ea-gotcha').fill('bot', { force: true });
    await page.getByRole('button', { name: 'Send application' }).click();
    await page.getByText('Application sent.').waitFor();
    expect(posts).toEqual([]);
    await close();
  });

  test('the privacy page names the processor, retention and contact', async () => {
    const { page, close } = await openPage(browser(), formOrigin);
    await page.goto(`${formOrigin}/privacy/`);
    const text = await page.locator('main').innerText();
    expect(text).toContain('through Example Forms');
    expect(text).toContain('Test builds keep nothing.');
    expect(text).toContain('hello@example.test');
    await close();
  });
});
