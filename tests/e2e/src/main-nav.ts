// FieldOps' main navigation: Jobs, a few feature pages beside it and the rest under More
// (Features on a narrow screen). A test finds a feature page's link the way a person does:
// beside Jobs, or by opening the menu.
import type { Locator, Page } from 'playwright';

export interface NavLinkOptions {
  readonly name: string;
  readonly exact?: boolean;
}

const nav = (page: Page): Locator => page.getByRole('navigation', { name: 'Main' });

/**
 * The visible link to a page in the main navigation, opening More when it is under it. Waits
 * (up to `timeoutMs`) for the link to appear, e.g. after a version goes live.
 */
export async function navLink(
  page: Page,
  options: NavLinkOptions,
  timeoutMs = 30_000,
): Promise<Locator> {
  const link = nav(page).getByRole('link', options);
  const menu = nav(page).getByRole('button', { name: /^(More|Features)$/ });
  const until = Date.now() + timeoutMs;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- polling the page
    if ((await link.count()) > 0) return link;
    // oxlint-disable-next-line no-await-in-loop -- polling the page
    if ((await menu.count()) > 0 && (await menu.getAttribute('aria-expanded')) !== 'true') {
      // oxlint-disable-next-line no-await-in-loop -- polling the page
      await menu.click();
      continue;
    }
    if (Date.now() > until) {
      throw new Error(`no link ${JSON.stringify(options.name)} in the main navigation`);
    }
    // oxlint-disable-next-line no-await-in-loop -- polling the page
    await page.waitForTimeout(250);
  }
}

/** How many distinct pages the main navigation links to by this name, beside Jobs or under More. */
export async function navCount(page: Page, options: NavLinkOptions): Promise<number> {
  const anchors = await nav(page).locator('a').all();
  const hrefs = new Set<string>();
  for (const anchor of anchors) {
    // oxlint-disable-next-line no-await-in-loop -- a handful of links
    const text = ((await anchor.textContent()) ?? '').trim();
    const matches = options.exact === true ? text === options.name : text.includes(options.name);
    // oxlint-disable-next-line no-await-in-loop -- a handful of links
    if (matches) hrefs.add((await anchor.getAttribute('href')) ?? text);
  }
  return hrefs.size;
}
