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
    import.meta.resolve('@fontsource-variable/geist/files/geist-latin-wght-normal.woff2'),
  ),
);
const mark = `<svg width="96" height="96" viewBox="0 0 32 32" fill="#263e32"><rect x="3" y="23" width="26" height="6" rx="1.5"/><rect x="3" y="11" width="7.5" height="9" rx="1.25"/><circle cx="16" cy="15.5" r="4.5"/><path d="M21.5 20v-4.75a3.75 3.75 0 0 1 7.5 0V20z"/></svg>`;
const html = `<!doctype html><html><head><style>
@font-face { font-family: Geist; src: url(data:font/woff2;base64,${font.toString('base64')}) format('woff2'); font-weight: 100 900; }
html, body { margin: 0; width: 1200px; height: 630px; }
body { box-sizing: border-box; padding: 72px 80px; background: #e4e9e1; color: #1f2823; font-family: Geist; display: flex; flex-direction: column; justify-content: space-between; }
.brand { display: flex; align-items: center; gap: 22px; font-size: 56px; font-weight: 640; letter-spacing: -0.035em; }
h1 { margin: 0; font-size: 104px; line-height: 0.96; letter-spacing: -0.045em; font-weight: 660; max-width: 900px; }
p { margin: 0; font-size: 30px; color: #4b5850; }
.bar { display: flex; gap: 14px; }
.bar span { height: 14px; border-radius: 7px; background: #263e32; }
.bar span.s { background: #a8c4a2; }
</style></head><body>
<div class="brand">${mark}<span>eachform</span></div>
<h1>Make your software theirs.</h1>
<div><div class="bar"><span style="width:420px"></span><span class="s" style="width:120px"></span><span class="s" style="width:60px"></span></div>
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
