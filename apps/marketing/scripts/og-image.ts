/**
 * Renders the 1200x630 social card to public/og/eachform.png with Chromium. Run after changing
 * the brand or headline; the PNG is committed so builds need no browser.
 *
 *   node scripts/og-image.ts
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

const font = await readFile(
  fileURLToPath(
    import.meta
      .resolve('@fontsource-variable/atkinson-hyperlegible-next/files/atkinson-hyperlegible-next-latin-wght-normal.woff2'),
  ),
);
// The Console's mark and palette (src/styles/global.css).
const mark = `<svg width="88" height="88" viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="4" fill="#161b2e"/><rect x="12" y="12" width="7" height="7" rx="1.5" fill="#5b36e0"/></svg>`;
const html = `<!doctype html><html><head><style>
@font-face { font-family: Atkinson; src: url(data:font/woff2;base64,${font.toString('base64')}) format('woff2'); font-weight: 200 800; }
html, body { margin: 0; width: 1200px; height: 630px; }
body { box-sizing: border-box; padding: 72px 80px; background: #f3f4f7; color: #161b2e; font-family: Atkinson; display: flex; flex-direction: column; justify-content: space-between; }
.brand { display: flex; align-items: center; gap: 22px; font-size: 52px; font-weight: 720; letter-spacing: -0.01em; }
h1 { margin: 0; font-size: 104px; line-height: 0.98; letter-spacing: -0.035em; font-weight: 760; max-width: 900px; }
p { margin: 0; font-size: 30px; color: #535b6e; }
.bar { display: flex; gap: 14px; }
.bar span { height: 14px; border-radius: 7px; background: #161b2e; }
.bar span.s { background: #5b36e0; }
.bar span.m { background: #e7b53c; }
</style></head><body>
<div class="brand">${mark}<span>Eachform</span></div>
<h1>Make your software theirs.</h1>
<div><div class="bar"><span style="width:420px"></span><span class="s" style="width:120px"></span><span class="m" style="width:60px"></span></div>
<p style="margin-top:22px">Infrastructure for adaptive software. In development.</p></div>
</body></html>`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  await page.setContent(html);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: fileURLToPath(new URL('../public/og/eachform.png', import.meta.url)),
  });
} finally {
  await browser.close();
}
