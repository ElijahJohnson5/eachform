import type { Page } from 'playwright';
import { describe, expect, inject, test } from 'vitest';

import { ROUTES, VIEWPORTS, openPage, useBrowser } from './browser.ts';

const origin = inject('siteOrigin');
const browser = useBrowser();

describe('every public route', () => {
  test.each(ROUTES)('$path renders with its metadata and no errors', async ({ path, h1 }) => {
    const { page, problems, close } = await openPage(browser(), origin);
    const response = await page.goto(origin + path, { waitUntil: 'networkidle' });
    expect(response?.status()).toBe(200);
    expect(await page.locator('h1').allInnerTexts()).toEqual([h1]);
    expect(await page.title()).toMatch(/Eachform/);
    const head = await page.evaluate(() => ({
      description: document.querySelector('meta[name="description"]')?.getAttribute('content'),
      canonical: document.querySelector('link[rel="canonical"]')?.getAttribute('href'),
      robots: document.querySelector('meta[name="robots"]')?.getAttribute('content'),
      ogImage: document.querySelector('meta[property="og:image"]')?.getAttribute('content'),
      csp: document
        .querySelector('meta[http-equiv="content-security-policy"]')
        ?.getAttribute('content'),
      main: document.querySelectorAll('main').length,
    }));
    expect(head.description?.length).toBeGreaterThan(50);
    expect(head.canonical).toBe(`https://eachform.io${path}`);
    // CI and preview builds never ask to be indexed (PUBLIC_SITE_INDEXABLE is unset).
    expect(head.robots).toBe('noindex, nofollow');
    expect(head.ogImage).toBe('https://eachform.io/og/eachform.png');
    expect(head.csp).toContain("default-src 'self'");
    expect(head.main).toBe(1);
    expect(problems).toEqual([]);
    await close();
  });

  test('titles and descriptions are unique', async () => {
    const { page, close } = await openPage(browser(), origin);
    const heads: { title: string; description: string }[] = [];
    // One page, visited in turn.
    for (const { path } of ROUTES) {
      // oxlint-disable-next-line no-await-in-loop -- sequential navigation of one page
      await page.goto(origin + path);
      // oxlint-disable-next-line no-await-in-loop -- sequential navigation of one page
      const [title, description] = await Promise.all([
        page.title(),
        page.getAttribute('meta[name="description"]', 'content'),
      ]);
      heads.push({ title, description: description ?? '' });
    }
    expect(new Set(heads.map((head) => head.title)).size).toBe(ROUTES.length);
    expect(new Set(heads.map((head) => head.description)).size).toBe(ROUTES.length);
    await close();
  });
});

const byText = (a: string, b: string) => a.localeCompare(b);

/** Every href on a page, resolved against it. */
async function linksOn(page: Page, url: string): Promise<URL[]> {
  await page.goto(url);
  const hrefs = await page.$$eval('a[href]', (links) =>
    links.map((link) => link.getAttribute('href') ?? ''),
  );
  return hrefs.filter((href) => !href.startsWith('mailto:')).map((href) => new URL(href, url));
}

test('every internal link and fragment on every page resolves', async () => {
  const { page, close } = await openPage(browser(), origin);
  const failures: string[] = [];
  const statuses = new Map<string, number>();
  const pages = [...ROUTES.map(({ path }) => path), '/missing/'];
  for (const path of pages) {
    // oxlint-disable-next-line no-await-in-loop -- one page, visited in turn
    const links = await linksOn(page, origin + path);
    for (const url of links) {
      // The site has no external links yet, and canonical paths end with a slash.
      if (url.origin !== origin) failures.push(`${path}: external link ${url.href}`);
      // A file, such as a full-size product screenshot: it must exist.
      else if (/\.\w+$/.test(url.pathname)) statuses.set(url.pathname, 0);
      else if (!url.pathname.endsWith('/')) failures.push(`${path}: ${url.pathname} lacks /`);
      // The page itself was just loaded (and /missing/ is meant to be a 404).
      else if (url.pathname !== path) statuses.set(url.pathname, 0);
      if (url.hash !== '') {
        const html =
          url.pathname === new URL(page.url()).pathname
            ? // oxlint-disable-next-line no-await-in-loop -- one page, visited in turn
              await page.content()
            : // oxlint-disable-next-line no-await-in-loop -- one page, visited in turn
              await page.request.get(origin + url.pathname).then((response) => response.text());
        if (!html.includes(`id="${url.hash.slice(1)}"`)) failures.push(`${path}: ${url.href}`);
      }
    }
  }
  await Promise.all(
    [...statuses.keys()].map(async (pathname) => {
      const response = await page.request.get(origin + pathname, { maxRedirects: 0 });
      statuses.set(pathname, response.status());
    }),
  );
  for (const [pathname, status] of statuses) {
    if (status !== 200) failures.push(`${pathname}: HTTP ${status}`);
  }
  expect(failures).toEqual([]);
  expect(statuses.size).toBeGreaterThanOrEqual(ROUTES.length);
  await close();
});

test('unknown paths get the static not-found page with a 404 status', async () => {
  const { page, problems, close } = await openPage(browser(), origin);
  const response = await page.goto(`${origin}/no-such-page/`);
  expect(response?.status()).toBe(404);
  expect(await page.locator('h1').innerText()).toBe('There’s no page at this address.');
  expect(await page.getAttribute('meta[name="robots"]', 'content')).toBe('noindex, nofollow');
  expect(problems).toEqual([]);
  await close();
});

test('robots.txt and the sitemap match a non-production build', async () => {
  const { page, close } = await openPage(browser(), origin);
  const robots = await page.request.get(`${origin}/robots.txt`).then((r) => r.text());
  expect(robots).toBe('User-agent: *\nDisallow: /\n');
  const sitemap = await page.request.get(`${origin}/sitemap-0.xml`).then((r) => r.text());
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1] ?? '');
  expect(locs.toSorted(byText)).toEqual(
    ROUTES.map(({ path }) => `https://eachform.io${path}`).toSorted(byText),
  );
  await close();
});

describe.each(Object.entries(VIEWPORTS))('%s layout', (_name, viewport) => {
  test('no page scrolls sideways', async () => {
    const { page, close } = await openPage(browser(), origin, { viewport });
    const overflow: Record<string, number> = {};
    for (const { path } of ROUTES) {
      // oxlint-disable-next-line no-await-in-loop -- one page, visited in turn
      await page.goto(origin + path, { waitUntil: 'networkidle' });
      // oxlint-disable-next-line no-await-in-loop -- one page, visited in turn
      overflow[path] = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
    }
    expect(overflow).toEqual(Object.fromEntries(ROUTES.map(({ path }) => [path, 0])));
    await close();
  });
});

test('the small-screen menu opens without JavaScript', async () => {
  const { page, close } = await openPage(browser(), origin, {
    viewport: VIEWPORTS.mobile,
    javaScriptEnabled: false,
  });
  await page.goto(origin);
  await page.getByText('Menu', { exact: true }).click();
  await page.locator('details').getByRole('link', { name: 'Developers' }).click();
  await page.waitForURL(`${origin}/developers/`);
  expect(new URL(page.url()).pathname).toBe('/developers/');
  await close();
});

test('reduced motion turns off smooth scrolling', async () => {
  const { page, close } = await openPage(browser(), origin, { reducedMotion: 'reduce' });
  await page.goto(origin);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior)).toBe(
    'auto',
  );
  await close();
});
