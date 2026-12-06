import { createRequire } from 'node:module';

import { describe, expect, inject, test } from 'vitest';

import { ROUTES, VIEWPORTS, openPage, useBrowser } from './browser.ts';

const origin = inject('siteOrigin');
const browser = useBrowser();
const axePath = createRequire(import.meta.url).resolve('axe-core/axe.min.js');

declare global {
  interface Window {
    /** axe-core's global, injected by the test. */
    axe?: { run: (options: object) => Promise<{ violations: AxeViolation[] }> };
  }
}

interface AxeViolation {
  id: string;
  impact: string | null;
  help: string;
  nodes: { target: unknown[] }[];
}

// Automated checks catch a subset of WCAG 2.2 AA failures; they don't establish conformance.
// Both themes: the site follows the system's colour scheme (ThemeSwitch pins one).
describe.each([
  ['desktop', 'light'],
  ['desktop', 'dark'],
  ['mobile', 'light'],
  ['mobile', 'dark'],
] as const)('axe, %s, %s', (size, colorScheme) => {
  test.each([...ROUTES, { path: '/missing/', h1: '' }])('$path', async ({ path }) => {
    // bypassCSP only lets the test inject axe; the site's own scripts are checked elsewhere.
    const { page, close } = await openPage(browser(), origin, {
      viewport: VIEWPORTS[size],
      colorScheme,
      bypassCSP: true,
    });
    await page.goto(origin + path, { waitUntil: 'networkidle' });
    await page.addScriptTag({ path: axePath });
    const violations = await page.evaluate(async () => {
      const { axe } = window;
      if (axe === undefined) throw new Error('axe-core did not load');
      const result = await axe.run({
        runOnly: {
          type: 'tag',
          values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'],
        },
      });
      return result.violations.map((violation) => ({
        id: violation.id,
        impact: violation.impact,
        help: violation.help,
        targets: violation.nodes.map((node) => node.target.join(' ')).slice(0, 5),
      }));
    });
    expect(violations).toEqual([]);
    await close();
  });
});
