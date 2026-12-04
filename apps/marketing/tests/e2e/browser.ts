import { chromium, type Browser, type BrowserContextOptions, type Page } from 'playwright';
import { afterAll, beforeAll } from 'vitest';

/** Every public route, with the h1 each must show. */
export const ROUTES = [
  { path: '/', h1: 'Make your software theirs.' },
  { path: '/product/', h1: 'One product. Shaped by each customer.' },
  { path: '/developers/', h1: 'For the engineers who have to say yes.' },
  { path: '/early-access/', h1: 'Become a design partner' },
  { path: '/privacy/', h1: 'Privacy' },
] as const;

export const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 820, height: 1180 },
  mobile: { width: 390, height: 844 },
} as const;

/** One Chromium per test file. */
export function useBrowser(): () => Browser {
  let browser: Browser | undefined;
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });
  return () => {
    if (browser === undefined) throw new Error('browser not launched');
    return browser;
  };
}

export interface TrackedPage {
  readonly page: Page;
  /** Console errors, page errors and requests to any other origin. */
  readonly problems: string[];
  readonly close: () => Promise<void>;
}

/**
 * A fresh page that records console errors (CSP violations included), uncaught exceptions and
 * any request leaving the site's origin. Expected 404 responses are not problems.
 */
export async function openPage(
  browser: Browser,
  origin: string,
  options: BrowserContextOptions = {},
): Promise<TrackedPage> {
  const context = await browser.newContext({ viewport: VIEWPORTS.desktop, ...options });
  const page = await context.newPage();
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    if (message.text().includes('status of 404')) return;
    problems.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin !== origin && url.protocol !== 'data:') problems.push(`external: ${url.href}`);
  });
  return { page, problems, close: () => context.close() };
}
