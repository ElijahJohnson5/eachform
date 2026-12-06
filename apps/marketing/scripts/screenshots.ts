/* oxlint-disable eslint/no-await-in-loop -- one page at a time, in a fixed order */
/**
 * Full-page screenshots of the built site for visual review (not a test).
 *
 *   pnpm run build && node scripts/screenshots.ts <outDir> [paths] [widths] [schemes]
 *
 * paths: comma-separated, default every page; widths: default 1440,820,390; schemes: light, dark
 * or both (default light), as the system colour scheme. Reports console errors and horizontal
 * overflow per page.
 */
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

import { serveStatic } from '../tests/e2e/static-server.ts';

const [
  out,
  pathsArg = '/,/product/,/developers/,/early-access/,/privacy/,/missing/',
  widthsArg = '1440,820,390',
  schemesArg = 'light',
] = process.argv.slice(2);
if (out === undefined) {
  console.error('usage: node scripts/screenshots.ts <outDir> [paths] [widths]');
  process.exit(2);
}
await mkdir(out, { recursive: true });
const site = await serveStatic(fileURLToPath(new URL('../dist', import.meta.url)));
const browser = await chromium.launch();
try {
  const schemes = schemesArg.split(',').filter((scheme) => scheme === 'light' || scheme === 'dark');
  for (const [width, colorScheme] of widthsArg
    .split(',')
    .map(Number)
    .flatMap((size) => schemes.map((scheme) => [size, scheme] as const))) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme });
    page.on('console', (message) => {
      if (message.type() === 'error')
        console.error(`console error (${page.url()}): ${message.text()}`);
    });
    page.on('pageerror', (error) => console.error(`page error (${page.url()}): ${error.message}`));
    for (const path of pathsArg.split(',')) {
      await page.goto(site.origin + path, { waitUntil: 'networkidle' });
      // Scroll through once so lazy images load before the full-page capture.
      await page.evaluate(async () => {
        for (let y = 0; y < document.body.scrollHeight; y += window.innerHeight / 2) {
          window.scrollTo(0, y);
          await new Promise((done) => setTimeout(done, 150));
        }
        window.scrollTo(0, 0);
      });
      await page.waitForLoadState('networkidle');
      const suffix = colorScheme === 'dark' ? '-dark' : '';
      const name = `${path.replaceAll('/', '_').replace(/^_|_$/g, '') || 'home'}-${width}${suffix}.png`;
      await page.screenshot({ path: `${out}/${name}`, fullPage: true });
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      console.warn(`${name}${overflow > 0 ? `  horizontal overflow ${overflow}px` : ''}`);
    }
    await page.close();
  }
} finally {
  await browser.close();
  await site.close();
}
