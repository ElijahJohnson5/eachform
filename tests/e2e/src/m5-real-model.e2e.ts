// M5′ real-model smoke (optional, paid): one feature from a blank Studio on the real model the
// owner's environment names, on the same frozen stack as the run (src/m5/stack.ts). Skipped
// unless M5_REAL_MODEL=1 and a key is set; it makes real model calls. It checks the run's wiring,
// not the model: a first draft (a usable preview) within 60 s and a publish under Recommended.
//
//   M5_REAL_MODEL=1 ANTHROPIC_API_KEY=… E2E_APP_DATABASE=fieldservice_m5_test \
//     mise run e2e:managed -- src/m5-real-model.e2e.ts
//
// Own control database (eachform_control_e2e_m5_model). The key only reaches the app's process.
import { mkdirSync } from 'node:fs';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { USERS } from './harness.ts';
import { chooseModel } from './m5/model.ts';
import { providerSetup } from './m5/setup.ts';
import { startM5Stack, type M5Stack } from './m5/stack.ts';
import { REPO } from './managed/stack.ts';
import { signIn } from './pages.ts';
import { liveInEditor, publishFromEditor } from './studio-blank/steps.ts';
import { goHome, openStudio, STUDIO_RELAY } from './studio-ui.ts';

const DIR = `${REPO}target/e2e-managed-m5-model`;
const model = chooseModel(process.env, undefined);
const enabled = process.env['M5_REAL_MODEL'] === '1' && model.kind !== 'none';

describe.skipIf(!enabled)('M5′ real-model smoke', () => {
  let browser: Browser;
  let m5: M5Stack;
  let admin: Page;

  beforeAll(async () => {
    const adminUrl = process.env['E2E_CONTROL_ADMIN_URL'];
    const appDatabaseUrl = process.env['DATABASE_URL'];
    if (!adminUrl || !appDatabaseUrl) throw new Error('run through `mise run e2e:managed`');
    if (model.kind === 'none' || model.kind === 'scripted') throw new Error('no real model');
    browser = await chromium.launch();
    mkdirSync(DIR, { recursive: true });
    m5 = await startM5Stack(browser, {
      dir: DIR,
      controlDatabase: 'eachform_control_e2e_m5_model',
      controlAdminUrl: adminUrl,
      appDatabaseUrl,
      model,
      echo: process.env['E2E_VERBOSE'] === '1',
    });
    await providerSetup(m5.cli, m5.file.runtimeUrl, `${DIR}/provider`);
    ({ page: admin } = await signIn(browser, USERS.acmeAdmin.email, m5.file.appUrl));
    await openStudio(admin);
  });

  afterAll(async () => {
    await browser?.close();
    await m5?.stop();
  });

  it('drafts a feature from one sentence within 60 s and publishes it in policy', async () => {
    await goHome(admin);
    await admin
      .getByLabel('What should your new feature do?')
      .fill('Track the equipment we bring to each job and show what needs attention.');
    await admin.getByLabel('Called').fill('Equipment');
    const started = admin.waitForResponse(
      (response) =>
        response.url().endsWith(`${STUDIO_RELAY}/authoring/conversations`) &&
        response.request().method() === 'POST',
    );
    const asked = Date.now();
    await admin.getByRole('button', { name: 'Start', exact: true }).click();
    expect((await started).status()).toBe(201);
    // A real model may ask a question first; the smoke only accepts a draft.
    await admin.getByTestId('authoring-preview').waitFor({ timeout: 120_000 });
    const seconds = (Date.now() - asked) / 1000;
    expect(seconds, `first draft after ${seconds} s`).toBeLessThanOrEqual(60);
    await publishFromEditor(admin, '1.0.0', 'permit');
    await liveInEditor(admin);
  });
});
