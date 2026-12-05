// E5-1 (ADR-0035): a tenant admin starts "Job tasks" in Studio and, by direct edits, gives each
// task a due date, a priority (a choice), an estimate (an amount in USD) and an assignee (one of
// the organization's people), and sorts the list by due date. The preview shows the
// organization's own people and jobs, read only. Published under Recommended, the team enters
// tasks with real inputs, sees them formatted and in due-date order, and the host refuses values
// the browser could forge (another organization's person, a day that does not exist). Then the
// admin adds "Urgent" to the published priority: additive, so it goes live with no review.
//
// Everything is real: management, the build worker, the runtime in managed mode, the built
// reference app with its Studio relay on the scripted adapter, Postgres, S3 and Chromium, on the
// E3-c stack with its own control database.
import { chromium, type Browser, type Locator, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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
import {
  APP_ENV,
  eachform,
  generation,
  nextGeneration,
  prop,
  stack,
  stopStack,
} from './studio-draft-publish/stack.ts';
import {
  addField,
  addSteps,
  added,
  addTask,
  ASK,
  edited,
  panel,
  RENAME_LINK,
  showInList,
  tasksList,
} from './studio-field-kinds/steps.ts';
import { editor, LONG, openStudio, send } from './studio-ui.ts';

const SUITE = {
  name: 'studio-field-kinds',
  database: 'eachform_control_e2e_studio_field_kinds',
};
const JOB = JOBS.acmeCommercialHigh;
const PAGE = `/custom/job-tasks?jobId=${JOB.id}`;
const CONVERSATIONS_KEY = 'eachform.studio.conversations';
const SCREENS = process.env['E2E_SCREENSHOTS'];

let browser: Browser;
let admin: Page;
let tasks: Started;

async function screenshot(page: Page, name: string): Promise<void> {
  if (SCREENS) await page.screenshot({ path: `${SCREENS}/${name}.png`, fullPage: true });
}

/**
 * The page in light and dark, and at 390px wide, when screenshots are asked for; only at a
 * stable point (a narrower window lays Studio out again). Never fails the test.
 */
async function screenshots(page: Page, name: string): Promise<void> {
  if (!SCREENS) return;
  const size = page.viewportSize() ?? { width: 1280, height: 900 };
  try {
    await screenshot(page, name);
    await page.emulateMedia({ colorScheme: 'dark' });
    await screenshot(page, `${name}-dark`);
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 390, height: 844 });
    await screenshot(page, `${name}-390`);
  } catch (error) {
    process.stdout.write(`screenshot ${name}: ${String(error)}\n`);
  } finally {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize(size);
  }
}

/** One element in light and dark (no relayout), when screenshots are asked for. */
async function elementShots(page: Page, element: Locator, name: string): Promise<void> {
  if (!SCREENS) return;
  try {
    await element.screenshot({ path: `${SCREENS}/${name}.png` });
    await page.emulateMedia({ colorScheme: 'dark' });
    await element.screenshot({ path: `${SCREENS}/${name}-dark.png` });
  } catch (error) {
    process.stdout.write(`screenshot ${name}: ${String(error)}\n`);
  } finally {
    await page.emulateMedia({ colorScheme: 'light' });
  }
}

/** "+ Field" open on `type` in the tasks list, shot, then cancelled (at 390px too). */
async function addFieldShots(page: Page, type: string, name: string): Promise<void> {
  if (!SCREENS) return;
  const open = async () => {
    await tasksList(page)
      .getByRole('button', { name: /Add a field/ })
      .click();
    const form = tasksList(page).getByRole('form', { name: 'New field' });
    await form
      .getByLabel('Name', { exact: true })
      .fill(type === 'Amount of money' ? 'Estimate' : 'Status');
    await form.getByLabel('Type').selectOption({ label: type });
    if (type === 'Choice from a list')
      await form.getByLabel('Choices').fill('Open\nWaiting on parts\nDone');
    return form;
  };
  try {
    const form = await open();
    await elementShots(page, panel(page), name);
    await form.getByRole('button', { name: 'Cancel' }).click();
  } catch (error) {
    process.stdout.write(`screenshot ${name}: ${String(error)}\n`);
  }
}

/**
 * "+ Field" at 390px: Studio lays itself out again for a narrow window (its panes become tabs),
 * so this is the last thing done in edit mode, and it leaves edit mode as it finds it.
 */
async function narrowAddFieldShot(page: Page, name: string): Promise<void> {
  if (!SCREENS) return;
  const size = page.viewportSize() ?? { width: 1280, height: 900 };
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const tab = editor(page).getByRole('tab', { name: 'Preview' });
    await tab.click();
    await page.waitForTimeout(1000);
    if ((await panel(page).count()) === 0) await editor(page).getByTestId('authoring-edit').click();
    await tasksList(page)
      .getByRole('button', { name: /Add a field/ })
      .click();
    const form = tasksList(page).getByRole('form', { name: 'New field' });
    await form.getByLabel('Name', { exact: true }).fill('Estimate');
    await form.getByLabel('Type').selectOption({ label: 'Amount of money' });
    await form.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SCREENS}/${name}.png` });
    await form.getByRole('button', { name: 'Cancel' }).click();
  } catch (error) {
    process.stdout.write(`screenshot ${name}: ${String(error)}\n`);
  } finally {
    await page.setViewportSize(size);
    await page.waitForTimeout(1000);
  }
}

function preview(page: Page) {
  return editor(page).getByTestId('authoring-preview');
}

function sheet(page: Page) {
  return preview(page).getByTestId('preview-page');
}

/** A browser-shaped submit of the new-task form as `email`. */
async function submitTask(email: string, values: Record<string, unknown>) {
  const base = stack().appUrl;
  return call('POST', '/api/eachform/page-submit', {
    base,
    headers: browserHeaders(base, await sessionCookie(email)),
    body: {
      surface: 'custom.page',
      feature: tasks.feature,
      slug: 'job-tasks',
      pageId: 'job-tasks',
      pageContext: { jobId: JOB.id },
      formId: 'add',
      values,
      idempotencyKey: crypto.randomUUID().replaceAll('-', ''),
    },
  });
}

/** The environment's publication requests, as the provider lists them. */
async function publicationRequests(): Promise<readonly unknown[]> {
  const listed = await eachform('publisher', 'publication', 'list', ...APP_ENV);
  const requests = prop(listed, 'requests');
  return Array.isArray(requests) ? requests : [];
}

/** Where `texts` first appear in `text`, in order (each must appear). */
function positions(text: string, texts: readonly string[]): number[] {
  return texts.map((item) => {
    const at = text.indexOf(item);
    if (at < 0) throw new Error(`“${item}” is not on the page`);
    return at;
  });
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

describe('E5-1: field kinds from Studio to the live app', () => {
  it('adds a due date, a priority, an estimate and an assignee from "+ Field"', async () => {
    tasks = await startSomethingNew(admin, ASK, 'Job tasks');
    await screenshot(admin, 'before-studio-draft');
    await editor(admin).getByTestId('authoring-edit').click();
    await tasksList(admin).waitFor();

    await addField(admin, { name: 'Due date', type: 'Date' });
    await edited(admin, 1, /Due date/);
    await added(admin, 'Due date');
    await addField(admin, {
      name: 'Priority',
      type: 'Choice from a list',
      choices: 'Low\nNormal\nHigh',
    });
    await edited(admin, 2, /Priority/);
    await added(admin, 'Priority');
    await addField(admin, { name: 'Estimate', type: 'Amount of money', currency: 'USD' });
    await edited(admin, 3, /Estimate/);
    await added(admin, 'Estimate');
    await addField(admin, { name: 'Assignee', type: 'Person' });
    await edited(admin, 4, /Assignee/);
    await added(admin, 'Assignee');
    await addFieldShots(admin, 'Amount of money', 'studio-add-money-field');
    await addFieldShots(admin, 'Choice from a list', 'studio-add-choice-field');
    await elementShots(admin, panel(admin), 'studio-fields');

    await showInList(admin, 'Due date');
    await edited(admin, 5, /Due date/);
    await showInList(admin, 'Priority');
    await edited(admin, 6, /Priority/);
    await showInList(admin, 'Estimate');
    await edited(admin, 7, /Estimate/);
    await showInList(admin, 'Assignee');
    await edited(admin, 8, /Assignee/);
    await tasksList(admin).getByLabel('Order').selectOption({ label: 'Due date, earliest first' });
    await edited(admin, 9, /earliest first/);
    await narrowAddFieldShot(admin, 'studio-add-money-field-390');
    // Done editing (a relaid-out Studio may have left edit mode already).
    if ((await panel(admin).count()) > 0) await editor(admin).getByTestId('authoring-edit').click();
    await panel(admin).waitFor({ state: 'detached' });

    // Nine direct edits on draft 1, and no request used.
    const view = await relayAs(
      USERS.acmeAdmin.email,
      'GET',
      `authoring/conversations/${tasks.conversation}`,
    );
    expect(prop(view.body, 'draft', 'version')).toBe(10);
    expect(prop(view.body, 'conversation', 'turnsLeft')).toBe(19);
  });

  it('previews the fields with the organization’s own people, read only', async () => {
    await sheet(admin).getByRole('link', { name: 'Tasks' }).first().click();
    await sheet(admin).getByRole('heading', { name: 'Tasks' }).first().waitFor();
    const assignee = sheet(admin).getByLabel('Assignee');
    await assignee.locator('option', { hasText: 'Tara Technician' }).waitFor({ state: 'attached' });
    const people = await assignee.locator('option').allTextContents();
    // The organization's members, never another organization's.
    expect(people).toEqual(expect.arrayContaining(['Ada Admin', 'Tara Technician']));
    expect(people.some((name) => name.startsWith('Bea') || name.startsWith('Ben'))).toBe(false);
    expect(await sheet(admin).getByLabel('Due date').getAttribute('type')).toBe('date');

    await addTask(sheet(admin), {
      title: 'Survey the roof',
      due: '2027-01-15',
      priority: 'High',
      estimate: '1,250.50',
      assignee: 'Tara Technician',
    });
    await sheet(admin).getByText('Preview only: nothing was saved.').waitFor();
    const row = sheet(admin).getByText('Survey the roof', { exact: true });
    await row.waitFor();
    await sheet(admin).getByText('Jan 15, 2027').first().waitFor();
    await sheet(admin).getByText('$1,250.50').first().waitFor();
    await screenshots(admin, 'studio-preview');
  });

  it('publishes under Recommended; the team enters, reads and sorts the new fields', async () => {
    await setPreset('recommended');
    const before = await generation();
    await publishFromEditor(admin, '1.0.0', 'permit');
    await liveInEditor(admin);
    await nextGeneration(before);

    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor.setViewportSize({ width: 1280, height: 900 });
    await supervisor.goto(PAGE);
    const main = supervisor.getByRole('main');
    await main.getByLabel('Due date').waitFor(LONG);

    // An amount with more decimals than dollars have is refused before anything is sent.
    await addTask(main, {
      title: 'Order panels',
      due: '2027-02-01',
      priority: 'Normal',
      estimate: '12.345',
      assignee: 'Theo Technician',
    });
    await main.getByText('Use at most 2 decimal places.').waitFor();
    expect((await storedRecords()).filter((record) => record.collection === 'jobTasks')).toEqual(
      [],
    );
    await main.getByLabel('Estimate').fill('300');
    await main.getByRole('button', { name: 'Add the task' }).click();
    await main.getByText('Order panels', { exact: true }).waitFor();

    await addTask(main, {
      title: 'Survey the roof',
      due: '2027-01-15',
      priority: 'High',
      estimate: '1,250.50',
      assignee: 'Tara Technician',
    });
    await main.getByText('Survey the roof', { exact: true }).waitFor();
    await supervisor.reload();
    await main.getByText('Survey the roof', { exact: true }).waitFor(LONG);
    const text = (await main.textContent()) ?? '';
    // Due date order: the earlier task first, whenever it was added.
    const [survey = 0, order = 0] = positions(text, ['Survey the roof', 'Order panels']);
    expect(survey).toBeLessThan(order);
    positions(text, ['Jan 15, 2027', 'Feb 1, 2027', '$1,250.50', '$300.00', 'Tara Technician']);
    await screenshots(supervisor, 'live-tasks');
    await supervisor.context().close();
  });

  it('refuses values the browser could forge: the host checks every kind itself', async () => {
    const before = await storedRecords();
    const valid = {
      title: 'Forged',
      dueDate: '2027-03-01',
      priority: 'low',
      estimate: 100,
      assignee: USERS.acmeTech1.id,
    };
    const otherOrganization = await submitTask(USERS.acmeSupervisor.email, {
      ...valid,
      assignee: USERS.birchAdmin.id,
    });
    expect(otherOrganization.status).toBe(422);
    const noSuchDay = await submitTask(USERS.acmeSupervisor.email, {
      ...valid,
      dueDate: '2027-02-30',
    });
    expect(noSuchDay.status).toBe(422);
    const fraction = await submitTask(USERS.acmeSupervisor.email, { ...valid, estimate: 1.5 });
    expect(fraction.status).toBe(422);
    expect(await storedRecords()).toEqual(before);
  });

  it('adds a choice to the published priority: additive, live with no review', async () => {
    await admin.evaluate((key) => localStorage.removeItem(key), CONVERSATIONS_KEY);
    await openStudio(admin);
    await admin.getByRole('button', { name: 'Change Job tasks', exact: true }).click();
    await editor(admin).getByLabel('Describe a change').waitFor(LONG);
    await send(admin, RENAME_LINK, 'draft');
    await editor(admin).getByTestId('authoring-edit').click(LONG);
    await tasksList(admin).getByRole('button', { name: 'Add a choice to Priority' }).click();
    const box = tasksList(admin).getByLabel('New choice', { exact: true });
    await box.fill('Urgent');
    await box.press('Enter');
    await editor(admin)
      .locator('[data-testid="authoring-turn"][data-kind="edit"]')
      .last()
      .getByText(/Urgent/)
      .first()
      .waitFor();
    await editor(admin).getByTestId('authoring-edit').click();

    await setPreset('recommended');
    const before = await generation();
    const earlier = new Set((await publicationRequests()).map((request) => prop(request, 'id')));
    await editor(admin).getByRole('button', { name: 'Publish', exact: true }).click();
    const dialog = admin.getByRole('dialog', { name: 'Publish to your team?' });
    await dialog.getByText(/as version 1\.\d+\.\d+\./).waitFor(LONG);
    await dialog
      .getByTestId('policy-outlook')
      .and(admin.locator('[data-outcome="permit"]'))
      .waitFor();
    await dialog.getByText(/Adds the choice “Urgent” to “Priority”/).waitFor();
    await screenshot(admin, 'studio-publish-choice');
    await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await liveInEditor(admin);
    await nextGeneration(before);

    const widened = (await publicationRequests()).find(
      (request) => !earlier.has(prop(request, 'id')),
    );
    expect(widened).toMatchObject({
      state: 'approved',
      decision: { outcome: 'permit', decidedBy: 'policy', reasons: [] },
    });
    // The choice is own data (schema.additive), the link text presentation.
    expect(prop(widened, 'decision', 'rules')).toEqual(['presentation', 'own-data']);

    // The team gets the new choice; the tasks saved before are untouched.
    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor.goto(PAGE);
    const main = supervisor.getByRole('main');
    await main.getByText('Survey the roof', { exact: true }).waitFor(LONG);
    await main
      .getByLabel('Priority')
      .locator('option', { hasText: 'Urgent' })
      .waitFor({ state: 'attached' });
    await addTask(main, {
      title: 'Replace the inverter',
      due: '2027-01-10',
      priority: 'Urgent',
      estimate: '80',
      assignee: 'Theo Technician',
    });
    await main.getByText('Replace the inverter', { exact: true }).waitFor();
    await supervisor.context().close();
  });
});
