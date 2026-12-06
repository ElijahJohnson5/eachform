// E5-4 (ADR-0037): a tenant admin starts "Job quotes" in Studio and, by direct edits, adds a
// Reason that shows, and is required, only when the quote's Status is Rejected, and a Total that
// is Quantity × Unit price (money), on the form and in the list. The preview applies the rules as
// the admin types. Published under Recommended, the team's form opens Reason only for a rejected
// quote and works out the total live; the host refuses a rejected quote without a reason and
// ignores a reason sent while the field is hidden, whatever the browser sends.
//
// Everything is real: management, the build worker, the runtime in managed mode, the built
// reference app with its Studio relay on the scripted adapter, Postgres, S3 and Chromium, on the
// E3-c stack with its own control database.
import { chromium, type Browser, type Locator, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getPool } from '../../../apps/reference-field-service/src/server/db/client.ts';
import { call, JOBS, sessionCookie, storedRecords, USERS } from './harness.ts';
import { browserHeaders } from './issue-resolution.ts';
import { signIn } from './pages.ts';
import { relayAs, setPreset, startBlankStack } from './studio-blank/stack.ts';
import {
  liveInEditor,
  publishFromEditor,
  startSomethingNew,
  type Started,
} from './studio-blank/steps.ts';
import { elementShots, narrowEditShots, pageShots } from './studio-conditions/shots.ts';
import {
  addReason,
  addSteps,
  addTotal,
  ASK,
  edited,
  panel,
  quoteForm,
  quotesList,
  ruleForReason,
} from './studio-conditions/steps.ts';
import {
  generation,
  nextGeneration,
  prop,
  stack,
  stopStack,
} from './studio-draft-publish/stack.ts';
import { editor, LONG, openStudio } from './studio-ui.ts';

const SUITE = {
  name: 'studio-conditions',
  database: 'eachform_control_e2e_studio_conditions',
};
const JOB = JOBS.acmeCommercialHigh;
const PAGE = `/custom/job-quotes?jobId=${JOB.id}`;
const REQUIRED = 'This field is required.';

let browser: Browser;
let admin: Page;
let quotes: Started;

function sheet(page: Page): Locator {
  return editor(page).getByTestId('authoring-preview').getByTestId('preview-page');
}

/** A browser-shaped submit of the new-quote form as `email`. */
async function submitQuote(email: string, values: Record<string, unknown>) {
  const base = stack().appUrl;
  return call('POST', '/api/eachform/page-submit', {
    base,
    headers: browserHeaders(base, await sessionCookie(email)),
    body: {
      surface: 'custom.page',
      feature: quotes.feature,
      slug: 'job-quotes',
      pageId: 'job-quotes',
      pageContext: { jobId: JOB.id },
      formId: 'add',
      values,
      idempotencyKey: crypto.randomUUID().replaceAll('-', ''),
    },
  });
}

/** Every stored quote, as the host's feature storage holds it (plain JSON). */
async function storedQuotes(): Promise<string[]> {
  const result = await getPool().query<{ value: Uint8Array }>(
    "SELECT value FROM eachform.feature_storage WHERE key LIKE 'eachform/v1/%/jobQuotes/r/%' ORDER BY key",
  );
  return result.rows.map(({ value }) => new TextDecoder().decode(value));
}

/** The new-quote form's fields, filled in the order a person would. */
async function fillQuote(
  where: Locator,
  quote: { title: string; status: string; quantity: string; unitPrice: string },
): Promise<void> {
  await where.getByLabel('Quote', { exact: true }).fill(quote.title);
  await where.getByLabel('Status', { exact: true }).selectOption({ label: quote.status });
  await where.getByLabel('Quantity', { exact: true }).fill(quote.quantity);
  await where.getByLabel('Unit price', { exact: true }).fill(quote.unitPrice);
}

function reason(where: Locator): Locator {
  // By its accessible name: the label's "Required" note is hidden from screen readers.
  return where.getByRole('textbox', { name: 'Reason', exact: true });
}

/** The form's Total row showing `text` (a key-value row inside the form). */
function total(where: Locator, text: string): Locator {
  return where.locator('dd', { hasText: text });
}

beforeAll(async () => {
  browser = await chromium.launch();
  await startBlankStack(browser, SUITE);
  addSteps(SUITE.name);
  ({ page: admin } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl));
  await admin.setViewportSize({ width: 1280, height: 900 });
  await openStudio(admin);
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
});

describe('E5-4: conditions and computed values from Studio to the live app', () => {
  it('adds Reason, shown and required only when Status is Rejected', async () => {
    quotes = await startSomethingNew(admin, ASK, 'Job quotes');
    await editor(admin).getByTestId('authoring-edit').click();
    await quoteForm(admin).waitFor();
    await elementShots(admin, quoteForm(admin), 'before-studio-form');

    await addReason(admin);
    await edited(admin, 1, /Reason/);

    const show = await ruleForReason(admin, 'Show only when…');
    await elementShots(admin, quoteForm(admin), 'studio-condition-control');
    await show.getByRole('button', { name: 'Save' }).click();
    await edited(admin, 2, /only when Status is Rejected/);

    const required = await ruleForReason(admin, 'Required when…');
    await required.getByRole('button', { name: 'Save' }).click();
    await edited(admin, 3, /required when Status is Rejected/);
    // Both rules read in words: in the open rules panel, and under the field once it closes.
    await elementShots(admin, quoteForm(admin), 'studio-rules-saved');
    await quoteForm(admin).getByRole('button', { name: 'Rules for Reason' }).click();
    const rules = quoteForm(admin).locator('.ef-edit-field__rule');
    await rules.getByText('Shows only when Status is Rejected').waitFor();
    await rules.getByText('Required when Status is Rejected').waitFor();
    expect(await rules.count()).toBe(2);
    await elementShots(admin, quoteForm(admin), 'studio-rules-summary');
  });

  it('adds Total = Quantity × Unit price on the form and in the list', async () => {
    const builder = await addTotal(admin, quoteForm(admin));
    await elementShots(admin, quoteForm(admin), 'studio-computed-builder');
    await builder.getByRole('button', { name: 'Add value' }).click();
    await edited(admin, 4, /Total/);
    await quoteForm(admin).getByText('Quantity × Unit price').waitFor();

    const inList = await addTotal(admin, quotesList(admin));
    await inList.getByRole('button', { name: 'Add value' }).click();
    await edited(admin, 5, /Total/);
    await narrowEditShots(admin);
    // Done editing (a relaid-out Studio may have left edit mode already).
    if ((await panel(admin).count()) > 0) await editor(admin).getByTestId('authoring-edit').click();
    await panel(admin).waitFor({ state: 'detached' });

    // Five direct edits on draft 1, and no request used.
    const view = await relayAs(
      USERS.acmeAdmin.email,
      'GET',
      `authoring/conversations/${quotes.conversation}`,
    );
    expect(prop(view.body, 'draft', 'version')).toBe(6);
  });

  it('previews the rules live: Reason opens for a rejected quote and the total follows', async () => {
    await sheet(admin).getByRole('link', { name: 'Quotes' }).first().click();
    const form = sheet(admin);
    await form.getByLabel('Status', { exact: true }).waitFor();
    expect(await reason(form).count()).toBe(0);
    await fillQuote(form, {
      title: 'Roof panels',
      status: 'Rejected',
      quantity: '3',
      unitPrice: '12.50',
    });
    await reason(form).waitFor();
    await total(form, '$37.50').first().waitFor();
    const status = form.getByLabel('Status', { exact: true });
    await status.selectOption({ label: 'Open' });
    await reason(form).waitFor({ state: 'detached' });
    await status.selectOption({ label: 'Rejected' });
    await form.getByRole('button', { name: 'Add the quote' }).click();
    await form.getByText(REQUIRED).waitFor();
    await elementShots(admin, sheet(admin), 'studio-preview');
    // Last: a narrow window lays Studio out again.
    await pageShots(admin, 'studio-preview-page');
  });

  it('publishes under Recommended; the live form shows, hides and computes', async () => {
    await setPreset('recommended');
    const before = await generation();
    await publishFromEditor(admin, '1.0.0', 'permit');
    await liveInEditor(admin);
    await nextGeneration(before);

    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor.setViewportSize({ width: 1280, height: 900 });
    await supervisor.goto(PAGE);
    const main = supervisor.getByRole('main');
    await main.getByLabel('Status', { exact: true }).waitFor(LONG);
    expect(await reason(main).count()).toBe(0);
    await fillQuote(main, { title: 'Inverter', status: 'Open', quantity: '2', unitPrice: '80' });
    await total(main, '$160.00').first().waitFor();
    await pageShots(supervisor, 'live-form-open');

    // Rejected: Reason opens and must be filled in; nothing is sent until it is.
    await main.getByLabel('Status', { exact: true }).selectOption({ label: 'Rejected' });
    await reason(main).waitFor();
    await main.getByLabel('Quantity', { exact: true }).fill('3');
    await total(main, '$240.00').first().waitFor();
    await main.getByRole('button', { name: 'Add the quote' }).click();
    await main.getByText(REQUIRED).waitFor();
    // Focus goes to the field to fill in.
    expect(await reason(main).and(supervisor.locator(':focus')).count()).toBe(1);
    expect(await storedQuotes()).toEqual([]);
    await pageShots(supervisor, 'live-form-rejected');

    await reason(main).fill('Over the customer’s budget');
    await main.getByRole('button', { name: 'Add the quote' }).click();
    await main.getByText('Inverter', { exact: true }).waitFor();
    await main.locator('li', { hasText: 'Inverter' }).getByText('$240.00').waitFor();
    const [stored = ''] = await storedQuotes();
    expect(JSON.parse(stored)).toMatchObject({
      body: {
        title: 'Inverter',
        status: 'rejected',
        reason: 'Over the customer’s budget',
        quantity: 3,
        unitPrice: 8000,
      },
    });
    // The form starts over: no status, so Reason closes again.
    await reason(main).waitFor({ state: 'detached' });
    await pageShots(supervisor, 'live-list');
    await supervisor.context().close();
  });

  it('refuses a rejected quote without a reason and ignores a reason sent while hidden', async () => {
    const before = await storedRecords();
    const valid = { title: 'Forged', status: 'rejected', quantity: 1, unitPrice: 100 };
    const missing = await submitQuote(USERS.acmeSupervisor.email, valid);
    expect(missing.status).toBe(422);
    expect(missing.text).toContain(REQUIRED);
    const blank = await submitQuote(USERS.acmeSupervisor.email, { ...valid, reason: '' });
    expect(blank.status).toBe(422);
    expect(await storedRecords()).toEqual(before);

    // Open: Reason is hidden, so a reason sent anyway is neither checked nor stored.
    const hidden = await submitQuote(USERS.acmeSupervisor.email, {
      ...valid,
      title: 'Sneaky',
      status: 'open',
      reason: 'x'.repeat(5000),
    });
    expect(hidden.status).toBe(200);
    const sneaky: unknown = (await storedQuotes())
      .map((quote): unknown => JSON.parse(quote))
      .find((quote) => prop(quote, 'body', 'title') === 'Sneaky');
    expect(prop(sneaky, 'body', 'status')).toBe('open');
    expect(prop(sneaky, 'body')).not.toHaveProperty('reason');
  });
});
