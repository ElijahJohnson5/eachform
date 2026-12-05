// E3-b (ADR-0029): a tenant admin starts something new in Studio, watches the first draft stream
// in, then edits it directly in the preview (no model call): renames a field, hides one, adds
// one, undoes the addition, and publishes. The organization's people get exactly the edited
// feature. Every step is a saved turn the conversation shows in the admin's own words.
//
// Everything is real: management, the build worker, the runtime in managed mode, the built
// reference app with its Studio relay (streaming through its single Eachform route) on the
// scripted adapter, Postgres, S3 and Chromium, on the E3-c stack with its own control database.
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { USERS } from './harness.ts';
import { signIn } from './pages.ts';
import { ASK, relayAs, setPreset, startBlankStack } from './studio-blank/stack.ts';
import {
  liveInEditor,
  publishFromEditor,
  startSomethingNew,
  type Started,
} from './studio-blank/steps.ts';
import {
  generation,
  nextGeneration,
  prop,
  stack,
  stopStack,
} from './studio-draft-publish/stack.ts';
import { editor, openStudio, STUDIO_RELAY } from './studio-ui.ts';

const SUITE = { name: 'studio-edit', database: 'eachform_control_e2e_studio_edit' };

let browser: Browser;
let admin: Page;
let loaners: Started;

/** Waits for the edit saved as turn number `count` (edits are the admin's own `edit` turns). */
async function edited(page: Page, count: number, text: RegExp): Promise<void> {
  const turns = editor(page).locator('[data-testid="authoring-turn"][data-kind="edit"]');
  await turns
    .nth(count - 1)
    .getByText(text)
    .waitFor();
}

function panel(page: Page) {
  return editor(page).getByTestId('edit-panel');
}

/** The "Tools on loan" list view in edit mode. */
function loansList(page: Page) {
  return panel(page).getByRole('region', { name: 'List: Tools lent out on this job' });
}

beforeAll(async () => {
  browser = await chromium.launch();
  await startBlankStack(browser, SUITE);
  ({ page: admin } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl));
  await admin.setViewportSize({ width: 1280, height: 900 });
  await openStudio(admin);
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
});

describe('E3-b: direct edits with undo, then publish', () => {
  it('streams the first draft of something new over SSE', async () => {
    const streamed = admin.waitForResponse(
      (response) =>
        response.url().includes(`${STUDIO_RELAY}/authoring/conversations/`) &&
        response.url().endsWith('/turns') &&
        response.request().method() === 'POST',
    );
    loaners = await startSomethingNew(admin, ASK.loaners, 'Loaner tools');
    const response = await streamed;
    expect(response.headers()['content-type']).toBe('text/event-stream; charset=utf-8');
    const events = await response.text();
    expect(events).toContain('event: ops');
    expect(events).toContain('event: saved');
    // Saved: nothing provisional is left, and the draft can be edited.
    expect(await editor(admin).getByTestId('authoring-working').count()).toBe(0);
    await editor(admin).getByTestId('authoring-edit').waitFor();
  });

  it('renames, hides and adds fields, each saved as its own step', async () => {
    await editor(admin).getByTestId('authoring-edit').click();
    await loansList(admin).waitFor();

    await loansList(admin).getByRole('button', { name: 'Rename field “Who has it”' }).click();
    const box = loansList(admin).getByLabel('New name for field “Who has it”');
    await box.fill('Borrower');
    await box.press('Enter');
    await edited(admin, 1, /renamed/i);

    await loansList(admin).getByRole('button', { name: 'Hide Due back' }).click();
    await edited(admin, 2, /Due back/);
    await loansList(admin).getByRole('button', { name: 'Show Due back' }).waitFor();

    await loansList(admin)
      .getByRole('button', { name: /Add a field/ })
      .click();
    await loansList(admin).getByLabel('Name', { exact: true }).fill('Asset tag');
    await loansList(admin).getByRole('button', { name: 'Add field' }).click();
    await edited(admin, 3, /Asset tag/);
    await loansList(admin).getByRole('button', { name: 'Rename field “Asset tag”' }).waitFor();

    const view = await relayAs(
      USERS.acmeAdmin.email,
      'GET',
      `authoring/conversations/${loaners.conversation}`,
    );
    // Three edits on draft 1: draft 4, and no request used.
    expect(prop(view.body, 'draft', 'version')).toBe(4);
    expect(prop(view.body, 'conversation', 'turnsLeft')).toBe(19);
    expect(prop(view.body, 'undo', 'changes')).toEqual([expect.stringContaining('Asset tag')]);
  });

  it('undoes the added field', async () => {
    await editor(admin)
      .getByRole('button', { name: /^Undo: .*Asset tag/ })
      .click();
    await edited(admin, 4, /undid/i);
    expect(
      await loansList(admin).getByRole('button', { name: 'Rename field “Asset tag”' }).count(),
    ).toBe(0);
    await loansList(admin).getByRole('button', { name: 'Rename field “Borrower”' }).waitFor();
    // Undo goes on backwards: the hidden field is next.
    await editor(admin)
      .getByRole('button', { name: /^Undo: .*Due back/ })
      .waitFor();
    await editor(admin).getByTestId('authoring-edit').click();
  });

  it('publishes the edited draft, and the team gets exactly that', async () => {
    await setPreset('recommended');
    const before = await generation();
    await publishFromEditor(admin, '1.0.0', 'permit');
    await liveInEditor(admin);
    await nextGeneration(before);

    const { page: supervisor } = await signIn(browser, USERS.acmeSupervisor.email, stack().appUrl);
    await supervisor
      .getByRole('navigation')
      .first()
      .getByRole('link', { name: 'Loaner tools' })
      .click();
    await supervisor.getByRole('link', { name: 'Tools on loan' }).first().click();
    const loans = supervisor.getByRole('main');
    await loans.getByText('Borrower').first().waitFor();
    expect(await loans.getByText('Who has it', { exact: true }).count()).toBe(0);
    expect(await loans.getByText('Asset tag').count()).toBe(0);
    // Hidden from the list only: the lending form still asks when it is due back.
    await loans.getByText('Due back').first().waitFor();
  });
});
