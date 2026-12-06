// E6-n (ADR-0041): what the navigation suite's admin does and checks, as reusable steps: the
// scripted chat answer that arranges the menu from another customization, the header's menu as
// a person reads it, and Studio's menu editor.
import type { Locator, Page } from 'playwright';

import { editor } from '../studio-ui.ts';

export const MENU = 'app.navigation';
export const SUITE = {
  name: 'studio-navigation',
  database: 'eachform_control_e2e_studio_navigation',
};

/** What the admin says in Equipment management's chat: a second arrangement of the menu. */
export const ASK_HIDE_CUSTOMERS = 'Hide Customers from the main menu for everyone.';

/** The scripted answer to {@link ASK_HIDE_CUSTOMERS}: one plan patch, a menu profile. */
export function navigationSteps(): readonly unknown[] {
  return [
    {
      when: { includes: ['Hide Customers from the main menu'] },
      reply: {
        kind: 'plan',
        message: 'Hid Customers from the main menu.',
        patch: [
          {
            op: 'add',
            path: '/navigation',
            value: { [MENU]: { items: [], hidden: [{ entry: 'customers' }] } },
          },
        ],
      },
    },
  ];
}

const nav = (page: Page): Locator => page.getByRole('navigation', { name: 'Main' });

/** In-page script: whether an element is laid out (not `display: none`, not `hidden`). */
const SHOWN = '(element) => element.getClientRects().length > 0';

/**
 * The header's menu as a person reads it: each visible link by its text, and each visible menu
 * button as `[Name]` (a group, More, or Menu on a phone).
 */
export async function navOrder(page: Page): Promise<string[]> {
  const read: unknown = await page.evaluate(`(() => {
    const shown = ${SHOWN};
    const root = document.querySelector('nav[aria-label="Main"]');
    const out = [];
    for (const child of root ? Array.from(root.children) : []) {
      if (!shown(child)) continue;
      if (child.tagName === 'A') out.push((child.innerText ?? '').trim());
      const button = child.querySelector(':scope > button');
      if (button && shown(button)) out.push('[' + (button.innerText ?? '').trim() + ']');
    }
    return out;
  })()`);
  return Array.isArray(read) ? read.map(String) : [];
}

/** Waits until the header's menu reads `expected` (no reload: in place, or after one). */
export async function navBecomes(
  page: Page,
  expected: readonly string[],
  reload = false,
): Promise<string[]> {
  const deadline = Date.now() + 60_000;
  let now = await navOrder(page);
  while (JSON.stringify(now) !== JSON.stringify(expected) && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling the rendered page
    await page.waitForTimeout(reload ? 1000 : 250);
    // oxlint-disable-next-line no-await-in-loop -- polling the rendered page
    if (reload) await page.reload();
    // oxlint-disable-next-line no-await-in-loop -- polling the rendered page
    now = await navOrder(page);
  }
  return now;
}

/** The visible links of the open menu (More, Menu or a group), group names as `Name:`. */
export async function openMenuRows(page: Page, button: string): Promise<string[]> {
  const menu = nav(page).getByRole('button', { name: button, exact: true });
  if ((await menu.getAttribute('aria-expanded')) !== 'true') await menu.click();
  const id = (await menu.getAttribute('aria-controls')) ?? '';
  await page.locator(`[id="${id}"]`).waitFor();
  const read: unknown = await page.evaluate(`(() => {
    const shown = ${SHOWN};
    const list = document.getElementById(${JSON.stringify(id)});
    return Array.from(list ? list.querySelectorAll('a, span[id]') : [])
      .filter(shown)
      .map((node) => (node.innerText ?? '').trim() + (node.tagName === 'A' ? '' : ':'));
  })()`);
  return Array.isArray(read) ? read.map(String) : [];
}

/** The menu editor in the Studio drawer. */
export function menuEditor(page: Page): Locator {
  return editor(page).getByTestId('menu-editor');
}

/** The menu editor's rows in order: `entry:<id>`, `page:<slug>`, groups as `[Name]`. */
export async function editorRows(page: Page): Promise<string[]> {
  await menuEditor(page).waitFor();
  const read: unknown = await page.evaluate(`(() => {
    const root = document.querySelector('[data-testid="menu-editor"] .ef-menu__list');
    return Array.from(
      root ? root.querySelectorAll('[data-link], [data-testid="menu-group"]') : [],
    ).map((node) =>
      node.getAttribute('data-testid') === 'menu-group'
        ? '[' + (node.querySelector('.ef-inline-name__text')?.textContent ?? '') + ']'
        : (node.getAttribute('data-link') ?? ''),
    );
  })()`);
  return Array.isArray(read) ? read.map(String) : [];
}

/**
 * What sticks out past the right edge of the viewport (the innermost such elements, as
 * `tag.class` with how far), so a page that scrolls sideways says why. Empty when nothing does.
 */
export async function sticksOut(page: Page): Promise<string[]> {
  const read: unknown = await page.evaluate(`(() => {
    const width = window.innerWidth;
    if (document.documentElement.scrollWidth <= width) return [];
    const out = [];
    for (const element of Array.from(document.body.querySelectorAll('*'))) {
      const right = element.getBoundingClientRect().right;
      if (right <= width + 0.5) continue;
      const inner = Array.from(element.children).some(
        (child) => child.getBoundingClientRect().right > width + 0.5,
      );
      if (inner) continue;
      const classes = String(element.className).split(' ').slice(0, 3).join('.');
      out.push(element.tagName.toLowerCase() + '.' + classes + ' +' + Math.round(right - width));
    }
    return out.length > 0 ? out.slice(0, 8) : ['the page scrolls sideways'];
  })()`);
  return Array.isArray(read) ? read.map(String) : [];
}
