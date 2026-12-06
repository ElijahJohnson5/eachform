// E4 (ADR-0030): a tenant admin previews a Studio draft with the organization's own records, read
// only, and sees the draft in place on the app's real pages while the Studio drawer is open.
// Nothing a preview does is saved or run (the browser sends no write and no action), the live
// data never reaches the control plane (its database and log never hold it) nor the relay's log,
// and no one but an admin of the organization sees a draft: a member gets the installed page,
// and `?eachform-preview=` is a 404 for them. With the provider's policy set to sample data,
// the same draft previews on the provider's sample data only.
//
// Everything is real: management, the build worker, the runtime in managed mode, the built
// reference app with its Studio relay on the scripted adapter, Postgres, S3 and Chromium, on the
// E3-c stack with its own control database.
import { readFileSync, writeFileSync } from 'node:fs';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { JOBS, USERS } from './harness.ts';
import { signIn } from './pages.ts';
import { ASK, relayAs, setPreset, startBlankStack } from './studio-blank/stack.ts';
import {
  liveInEditor,
  publishFromEditor,
  startSomethingNew,
  type Started,
} from './studio-blank/steps.ts';
import {
  APP_ENV,
  controlSql,
  eachform,
  generation,
  isObject,
  nextGeneration,
  prop,
  stack,
  stopStack,
} from './studio-draft-publish/stack.ts';
import { editor, LONG, openStudio, send, STUDIO_RELAY } from './studio-ui.ts';

const SUITE = {
  name: 'studio-live-preview',
  database: 'eachform_control_e2e_studio_live_preview',
};
const LIVE = 'Real data · nothing you do here is saved';
const JOB = JOBS.acmeCommercialHigh;
/** Only in the app's database: if it shows up anywhere else, live data leaked. */
const LIVE_TITLE = 'Rooftop array installation, 48 panels';
const SAMPLE_TITLE = 'Sample rooftop inverter swap';
/** Where Studio remembers the conversation it resumes per feature. */
const CONVERSATIONS_KEY = 'eachform.studio.conversations';

let browser: Browser;
let admin: Page;
let loaners: Started;
/** Every non-GET request the admin's browser sent while recording. */
let sent: string[] = [];

function preview(page: Page) {
  return editor(page).getByTestId('authoring-preview');
}

function sheet(page: Page) {
  return preview(page).getByTestId('preview-page');
}

function previewPath(): string {
  return `${STUDIO_RELAY}/authoring/conversations/${loaners.conversation}/preview`;
}

/** The preview relay operation, as `email`. */
function previewAs(email: string, body: unknown) {
  return relayAs(email, 'POST', `authoring/conversations/${loaners.conversation}/preview`, body);
}

/** Sets the environment's publish policy to preview drafts with `data`. */
async function previewData(data: 'live-read-only' | 'synthetic'): Promise<void> {
  const shown = await eachform('publisher', 'policy', 'show', ...APP_ENV);
  const policy = prop(shown, 'policy');
  if (!isObject(policy)) throw new Error(`policy show: ${JSON.stringify(shown)}`);
  const file = `${stack().config.dir}/policy-preview-${data}.json`;
  writeFileSync(file, JSON.stringify({ ...policy, preview: { data } }));
  await eachform('publisher', 'policy', 'set', file, ...APP_ENV);
}

/** Every row of every table of the suite's control database, as text. */
async function controlPlaneText(): Promise<string> {
  const tables = await controlSql(
    "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'",
  );
  const dumps = await Promise.all(
    tables.map(async (row) => {
      const name = String(row['table_name']).replaceAll('"', '""');
      const rows = await controlSql(`select row_to_json(t)::text as row from "${name}" t`);
      return rows.map((each) => String(each['row'])).join('\n');
    }),
  );
  return dumps.join('\n');
}

beforeAll(async () => {
  browser = await chromium.launch();
  await startBlankStack(browser, SUITE);
  ({ page: admin } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl));
  await admin.setViewportSize({ width: 1280, height: 900 });
  admin.on('request', (request) => {
    if (request.method() !== 'GET') {
      sent.push(`${request.method()} ${new URL(request.url()).pathname}`);
    }
  });
  await openStudio(admin);
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
});

describe('E4: live read-only previews', () => {
  it('previews a draft with the organization’s own jobs, read only', async () => {
    const capabilities = await relayAs(USERS.acmeAdmin.email, 'GET', 'capabilities');
    expect(prop(capabilities.body, 'preview')).toEqual({ data: 'live-read-only' });

    loaners = await startSomethingNew(admin, ASK.loaners, 'Loaner tools');
    await preview(admin).getByTestId('preview-data').getByText(LIVE, { exact: true }).waitFor();
    await preview(admin).getByText('Draft 1, real data').waitFor();
    await sheet(admin).getByText(LIVE_TITLE).waitFor();
    expect(await sheet(admin).getByText(SAMPLE_TITLE).count()).toBe(0);

    // A feature link is the app's own link; in the preview it moves the preview, not the tab.
    sent = [];
    const at = admin.url();
    await sheet(admin).getByRole('link', { name: 'Tools on loan' }).first().click();
    await sheet(admin).getByRole('heading', { name: 'Tools on loan' }).waitFor();
    expect(admin.url()).toBe(at);

    // Recording a loan changes this preview only: no write and no action leaves the browser.
    await sheet(admin).getByLabel('Tool').fill('Preview drill');
    await sheet(admin).getByLabel('Who has it').fill('Sam');
    await sheet(admin).getByLabel('Due back').fill('Friday');
    await sheet(admin).getByRole('button', { name: 'Record the loan' }).click();
    await sheet(admin).getByText('Preview only: nothing was saved.').waitFor();
    await sheet(admin).getByText('Preview drill', { exact: true }).waitFor();
    await preview(admin)
      .getByText('Would add “Preview drill” to tool loans. Only in this preview.')
      .waitFor();
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((request) => request === `POST ${previewPath()}`)).toBe(true);

    // Read again from the app: nothing was recorded.
    const again = await previewAs(USERS.acmeAdmin.email, {
      source: 'draft',
      slug: 'job-tool-loans',
      pageContext: { jobId: JOB.id },
    });
    expect(again.status).toBe(200);
    expect(JSON.stringify(again.body)).not.toContain('Preview drill');
  });

  it('shows a role as simulated people on sample data, never as someone', async () => {
    sent = [];
    await preview(admin).getByRole('radio').nth(1).check();
    await preview(admin)
      .getByTestId('preview-data')
      .getByText('Simulated data for this role', { exact: true })
      .waitFor();
    await preview(admin)
      .getByRole('navigation', { name: 'Preview pages' })
      .getByRole('button', { name: 'Loaner tools' })
      .click();
    await sheet(admin).getByText(SAMPLE_TITLE).first().waitFor();
    expect(await sheet(admin).getByText(LIVE_TITLE).count()).toBe(0);
    // Sample data is in the browser already: nothing was asked of the app.
    expect(sent).toEqual([]);
  });

  it('refuses a page the draft does not have, and anyone but an admin of the organization', async () => {
    const page = { source: 'draft', slug: 'tool-loans', pageContext: {} };
    expect((await previewAs(USERS.acmeAdmin.email, page)).status).toBe(200);
    const missing = await previewAs(USERS.acmeAdmin.email, { ...page, slug: 'no-such-page' });
    expect({ status: missing.status, code: prop(missing.body, 'code') }).toEqual({
      status: 404,
      code: 'not_found',
    });
    const member = await previewAs(USERS.acmeSupervisor.email, page);
    expect({ status: member.status, code: prop(member.body, 'code') }).toEqual({
      status: 403,
      code: 'studio_author_required',
    });
    const other = await previewAs(USERS.birchAdmin.email, page);
    expect(other.status).toBe(404);
    expect(JSON.stringify(other.body)).not.toContain(LIVE_TITLE);
    // Only what the operation takes: no resource, query or tree from the browser.
    const smuggled = await previewAs(USERS.acmeAdmin.email, { ...page, resource: 'jobs.list' });
    expect(smuggled.status).toBe(400);
  });

  it('shows an unpublished page to its admin at ?eachform-preview=, and a 404 to anyone else', async () => {
    const path = `/custom/tool-loans?eachform-preview=${loaners.conversation}`;
    const page = await admin.context().newPage();
    await page.goto(path);
    const draft = page.getByRole('region', { name: /^Previewing draft/ });
    await draft.waitFor();
    expect(await draft.textContent()).toContain(LIVE);
    await page.getByRole('heading', { name: 'Loaner tools', level: 1 }).waitFor();
    await draft.getByText(LIVE_TITLE).waitFor();
    // Its links stay on the draft, at the child page's address under its parent (ADR-0039).
    await draft.getByRole('link', { name: 'Tools on loan' }).first().click();
    await page.waitForURL(/\/custom\/tool-loans\/job-tool-loans\?.*eachform-preview=/);
    await page
      .getByRole('region', { name: /^Previewing draft/ })
      .getByText('Lend a tool')
      .waitFor();
    await page.close();

    // Not published: the page itself does not exist, for the admin too.
    const plain = await admin.context().newPage();
    expect((await plain.goto('/custom/tool-loans'))?.status()).toBe(404);
    await plain.close();

    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    expect((await supervisor.goto(path))?.status()).toBe(404);
    expect(await supervisor.getByText('Previewing draft').count()).toBe(0);
    await supervisor.context().close();

    const { page: birch } = await signIn(browser, USERS.birchAdmin.email, stack().appUrl);
    await birch.goto(path);
    await birch.getByText('This draft page isn’t available.', { exact: false }).waitFor();
    expect(await birch.getByText('Previewing draft').count()).toBe(0);
    await birch.context().close();
  });

  it('never gives the live data to the control plane or the relay log', async () => {
    expect(await controlPlaneText()).not.toContain(LIVE_TITLE);
    for (const service of ['management-web', 'management-queue', 'runtime', 'reference-app']) {
      const log = readFileSync(`${stack().logs}/${service}.log`, 'utf8');
      expect({ service, leaked: log.includes(LIVE_TITLE) }).toEqual({ service, leaked: false });
      expect({ service, leaked: log.includes('Preview drill') }).toEqual({
        service,
        leaked: false,
      });
    }
  });
});

describe('E4: the draft in place, on the app’s own page', () => {
  it('publishes Loaner tools, then drafts a change to it', async () => {
    await setPreset('recommended');
    const before = await generation();
    await publishFromEditor(admin, '1.0.0', 'permit');
    await liveInEditor(admin);
    await nextGeneration(before);
    // A new conversation on the published feature (the one that published it is closed): a
    // draft (the link reads "Loaners"), then "Who has it" becomes "Borrower" by a direct edit.
    await admin.evaluate((key) => localStorage.removeItem(key), CONVERSATIONS_KEY);
    await openStudio(admin);
    await admin.getByRole('button', { name: 'Change Loaner tools', exact: true }).click();
    await editor(admin).getByLabel('Describe a change').waitFor(LONG);
    await send(admin, 'Please call the link Loaners', 'draft');
    await editor(admin).getByTestId('authoring-edit').click(LONG);
    const list = editor(admin)
      .getByTestId('edit-panel')
      .getByRole('region', { name: 'List: Tools lent out on this job' });
    await list.getByRole('button', { name: 'Rename field “Who has it”' }).click();
    const box = list.getByLabel('New name for field “Who has it”');
    await box.fill('Borrower');
    await box.press('Enter');
    await list.getByRole('button', { name: 'Rename field “Borrower”' }).waitFor();
    expect(await list.getByRole('button', { name: 'Rename field “Who has it”' }).count()).toBe(0);
    await editor(admin).getByTestId('authoring-edit').click();
  });

  it('shows the draft on the page behind the drawer, to the admin only, until it closes', async () => {
    const path = `/custom/job-tool-loans?jobId=${JOB.id}`;
    await admin.goto(path);
    const main = admin.getByRole('main');
    await main.getByText('Who has it').first().waitFor();
    await admin.getByRole('button', { name: 'Customize' }).click();
    const drawer = admin.getByRole('dialog', { name: 'Customize FieldOps' });
    await drawer.getByRole('button', { name: /^(Change|Continue changing) Loaner tools$/ }).click();

    // Behind the drawer the page shows the draft, labelled, in this tab only.
    const draft = main.getByRole('region', { name: /^Previewing draft/ });
    await draft.waitFor(LONG);
    await draft.getByText('Borrower').first().waitFor();
    expect(await draft.textContent()).toContain(LIVE);

    // A member of the organization sees what is installed.
    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor.goto(path);
    await supervisor.getByRole('main').getByText('Who has it').first().waitFor();
    expect(await supervisor.getByText('Previewing draft').count()).toBe(0);
    expect(await supervisor.getByText('Borrower').count()).toBe(0);
    await supervisor.context().close();

    // Studio steps aside to show it, and comes back.
    const tab = drawer.getByRole('tab', { name: 'Preview' });
    if ((await tab.count()) > 0) await tab.click();
    await drawer.getByRole('button', { name: 'See it on the page' }).click();
    const back = admin.getByRole('button', { name: 'Back to Studio' });
    await back.waitFor();
    expect(await admin.getByRole('dialog', { name: 'Customize FieldOps' }).count()).toBe(0);
    await admin.keyboard.press('Escape');
    await drawer.waitFor();

    // Closed: the page is the installed one again.
    await drawer.getByRole('button', { name: 'Close' }).first().click();
    await drawer.waitFor({ state: 'hidden' });
    await main.getByText('Who has it').first().waitFor();
    expect(await admin.getByText('Previewing draft').count()).toBe(0);
  });
});

describe('E4: sample data when the provider says so', () => {
  it('previews with the provider’s sample data and reads nothing live', async () => {
    await previewData('synthetic');
    const capabilities = await relayAs(USERS.acmeAdmin.email, 'GET', 'capabilities');
    expect(prop(capabilities.body, 'preview')).toEqual({ data: 'synthetic' });
    const refused = await previewAs(USERS.acmeAdmin.email, {
      source: 'draft',
      slug: 'tool-loans',
      pageContext: {},
    });
    expect({ status: refused.status, code: prop(refused.body, 'code') }).toEqual({
      status: 409,
      code: 'preview_not_live',
    });

    sent = [];
    await openStudio(admin);
    await admin.getByRole('button', { name: /^(Change|Continue changing) Loaner tools$/ }).click();
    await preview(admin)
      .getByRole('navigation', { name: 'Preview pages' })
      .getByRole('button', { name: 'Loaner tools' })
      .click(LONG);
    await sheet(admin).getByText(SAMPLE_TITLE).first().waitFor();
    expect(await preview(admin).getByTestId('preview-data').count()).toBe(0);
    await preview(admin)
      .getByText(/^Draft \d+, sample data$/)
      .waitFor();
    expect(await sheet(admin).getByText(LIVE_TITLE).count()).toBe(0);
    expect(sent.filter((request) => request.endsWith('/preview'))).toEqual([]);
    await previewData('live-read-only');
  });
});
