// M4 slice 1 (ADR-0023): conversational draft authoring in Studio, end to end. A FieldOps tenant
// admin asks Studio, in the host's Studio screen, for a page of out-of-service equipment for the
// "shop leads"; Studio asks which FieldOps role they are (offering the declared roles), drafts
// the page after the answer, and previews it on synthetic data as an allowed and a blocked role;
// the admin renames its menu entry, asks for something FieldOps cannot do (texting a customer)
// and is told so with the draft kept. Customer Issue Tracking is refined through the same adapter
// and checker. Invalid model output (schema-invalid, and plans the checker keeps refusing), a
// stale draft, a stale base and another tenant's access are refused, and the last valid preview
// stays. Nothing is installed, published or written to records along the way.
//
// Real stack: management (own control database), build worker, runtime in managed mode, the
// built reference app with its Studio relay and the scripted (deterministic) authoring adapter,
// Postgres, S3 and Chromium.
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { call, JOBS, sessionCookie, storedRecords, USERS } from './harness.ts';
import { signIn } from './pages.ts';
import {
  activateContract,
  APP_ENV,
  eachform,
  generation,
  install,
  installations,
  nextGeneration,
  offer,
  prop,
  publishPlan,
  stack,
  startStack,
  stopStack,
} from './studio-authoring/stack.ts';
import { answer, editor, editorStatus, openStudio, send, startConversation } from './studio-ui.ts';

const RELAY = '/api/eachform/studio';
const EQUIPMENT = 'equipment-management';
const ISSUES = 'customer-issue-tracking';

let browser: Browser;
let conversation = '';
let liveBefore: { installations: unknown; generation: number; records: unknown } | undefined;

function browserHeaders(cookie: string): Record<string, string> {
  return {
    cookie,
    origin: stack().appUrl,
    'sec-fetch-site': 'same-origin',
    'x-eachform-request': '1',
  };
}

/** A browser-shaped request to the app's Studio relay. */
function relay(cookie: string, method: 'GET' | 'POST', operation: string, body?: unknown) {
  return call(method, `${RELAY}/${operation}`, {
    base: stack().appUrl,
    headers: browserHeaders(cookie),
    ...(body === undefined ? {} : { body }),
  });
}

async function live() {
  return {
    installations: await installations(),
    generation: await generation(),
    records: await storedRecords(),
  };
}

/** The last turn of a relay view. */
function lastTurn(view: unknown): unknown {
  const turns = prop(view, 'turns');
  return Array.isArray(turns) ? turns.at(-1) : undefined;
}

beforeAll(async () => {
  browser = await chromium.launch();
  await startStack(browser);
  await activateContract();
  const equipment = await publishPlan(EQUIPMENT);
  const issues = await publishPlan(ISSUES);
  let before = await generation();
  await install('tenant-a', equipment, ['jobs.read'], 'equipment=create,list,read,update');
  before = await nextGeneration(before);
  await install(
    'tenant-a',
    issues,
    ['jobs.read', 'jobs.notes.write'],
    'issues=create,list,read,update,transition',
  );
  await nextGeneration(before);
  await offer(equipment);
  // A live record, to show nothing in authoring touches it.
  const supervisor = await sessionCookie(USERS.acmeSupervisor.email);
  const created = await call('POST', '/api/eachform/page-submit', {
    base: stack().appUrl,
    headers: browserHeaders(supervisor),
    body: {
      surface: 'custom.page',
      feature: EQUIPMENT,
      slug: 'job-equipment',
      pageId: 'job-equipment',
      pageContext: { jobId: JOBS.acmeCommercialHigh.id },
      formId: 'add',
      values: { name: 'Torque wrench', serial: 'TW-1042', status: 'out_of_service', notes: '' },
      idempotencyKey: crypto.randomUUID().replaceAll('-', ''),
    },
  });
  if (created.status !== 200) throw new Error(`live record: ${created.text}`);
  liveBefore = await live();
});

afterAll(async () => {
  await browser?.close();
  await stopStack();
});

describe('M4 slice 1: conversational drafts in Studio', () => {
  it('clarifies the role, previews the draft as an allowed and a blocked role, refines it and keeps it on an unsupported request', async () => {
    const { page } = await signIn(browser, USERS.acmeAdmin.email, stack().appUrl);
    await openStudio(page);
    expect((await startConversation(page, EQUIPMENT)).status).toBe(201);
    const panel = editor(page);

    await send(
      page,
      'Add a page that lists all out of service equipment for the shop leads.',
      'clarification',
    );
    const question = panel.getByTestId('authoring-turn').last();
    await question.getByText('Who are your shop leads in FieldOps?', { exact: false }).waitFor();
    expect(await question.getByRole('button').allTextContents()).toEqual([
      'Supervisors: plan and oversee jobs and their crews',
      "Admins: administer the organization's FieldOps account",
    ]);
    await answer(page, /^Supervisors/);

    const preview = page.getByTestId('authoring-preview');
    await preview.getByRole('heading', { name: 'Draft 1', exact: true }).waitFor();
    await preview.getByRole('button', { name: 'Out-of-service equipment' }).click();
    // Live data is the first choice (E4); a sample role shows the provider's sample data.
    await preview.getByLabel('A supervisor at your organization').check();
    const shown = preview.getByTestId('preview-page');
    await shown.getByText('Sample multimeter', { exact: true }).waitFor();
    expect(await shown.getByText('Sample inverter', { exact: true }).count()).toBe(0);
    expect(await shown.getByText('Torque wrench').count()).toBe(0);
    await preview.getByLabel('A technician at your organization').check();
    await preview.getByTestId('preview-blocked').waitFor();
    await preview.getByLabel('A supervisor at another organization').check();
    await preview.getByTestId('preview-blocked').waitFor();
    await page
      .getByTestId('authoring-changes')
      .getByText('Adds the page “Out-of-service equipment”.')
      .waitFor();

    await send(
      page,
      'Change the navigation label to Shop: out of service and show the serial number first.',
      'draft',
    );
    await preview.getByRole('heading', { name: 'Draft 2', exact: true }).waitFor();
    await panel.getByText('Who can use it, and what it touches').click();
    await panel
      .getByText(
        /“Out-of-service equipment” \(menu: Shop: out of service\)\. Meant for supervisors\./,
      )
      .waitFor();

    await send(page, 'Can supervisors text the customer from the new page?', 'unsupported');
    await panel
      .getByTestId('authoring-turn')
      .last()
      .getByText(/does not offer features a way to send text messages \(SMS\)/)
      .waitFor();
    await preview.getByRole('heading', { name: 'Draft 2', exact: true }).waitFor();
    // Still a draft only this admin sees: nothing was checked or requested.
    await editorStatus(page, 'data-status', 'draft');
    await panel.getByText('Draft: your team doesn’t see it until you publish.').waitFor();
    await page.context().close();
  });

  it('keeps the last valid draft when the answer is schema-invalid or the plan keeps failing the checks', async () => {
    const admin = await sessionCookie(USERS.acmeAdmin.email);
    const started = await relay(admin, 'POST', 'authoring/conversations', { feature: EQUIPMENT });
    expect(started.status).toBe(201);
    conversation = String(prop(started.body, 'conversation', 'id'));
    const turn = (message: string, expectedVersion: number) =>
      relay(admin, 'POST', `authoring/conversations/${conversation}/turns`, {
        message,
        expectedVersion,
      });
    await turn('A page of out of service equipment for the shop leads', 0);
    const drafted = await turn('supervisor', 1);
    expect(prop(drafted.body, 'draft', 'version')).toBe(1);

    const malformed = await turn('malformed answer test', 2);
    expect(malformed.status).toBe(201);
    // An answer that never uses a tool runs the turn out of its 12 steps (ADR-0029).
    expect(lastTurn(malformed.body)).toMatchObject({
      kind: 'invalid',
      text: expect.stringContaining('needed more steps than Studio takes for one change'),
    });
    expect(prop(malformed.body, 'draft', 'version')).toBe(1);

    const unchecked = await turn('unchecked plan test', 3);
    expect(lastTurn(unchecked.body)).toMatchObject({
      kind: 'invalid',
      // In the administrator's words: no ids, the draft kept, what to do instead.
      text: 'The change shows a page to a role FieldOps doesn’t have. Your draft is unchanged. Say who the page is for using one of the app’s roles.',
      details: [],
      technical: expect.arrayContaining([expect.stringContaining('`shop_lead` is not a role')]),
    });
    expect(prop(unchecked.body, 'draft', 'version')).toBe(1);
    expect(prop(unchecked.body, 'conversation', 'state')).toBe('previewing');

    // A second window still showing version 3: refused, nothing saved.
    const stale = await turn('Rename the navigation label', 3);
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      code: 'stale_draft',
      message: expect.stringContaining('changed in another window'),
    });
    const reread = await relay(admin, 'GET', `authoring/conversations/${conversation}`);
    expect(prop(reread.body, 'conversation', 'version')).toBe(4);
  });

  it('refines Customer Issue Tracking through the same adapter and checker', async () => {
    const admin = await sessionCookie(USERS.acmeAdmin.email);
    const started = await relay(admin, 'POST', 'authoring/conversations', { feature: ISSUES });
    const id = String(prop(started.body, 'conversation', 'id'));
    const drafted = await relay(admin, 'POST', `authoring/conversations/${id}/turns`, {
      message: 'Show open high severity issues first in the issue queue.',
      expectedVersion: 0,
    });
    expect(drafted.status).toBe(201);
    // Severity first in the queue: a reordered list. Indexing the saved issues by severity, to
    // leave the others out, would change their storage, which the tool loop refuses (ADR-0029).
    expect(prop(drafted.body, 'draft', 'changes')).toEqual([
      expect.objectContaining({ kind: 'version', after: '1.2.0' }),
      expect.objectContaining({ kind: 'page_layout', subject: 'issue-queue' }),
    ]);
  });

  it('hides a conversation from another tenant with a uniform not-found', async () => {
    const birch = await sessionCookie(USERS.birchAdmin.email);
    const read = await relay(birch, 'GET', `authoring/conversations/${conversation}`);
    expect(read).toMatchObject({ status: 404, body: { code: 'not_found' } });
    const missing = await relay(birch, 'GET', `authoring/conversations/${crypto.randomUUID()}`);
    expect(missing).toMatchObject({ status: 404, body: { code: 'not_found' } });
    const refine = await relay(birch, 'POST', `authoring/conversations/${conversation}/turns`, {
      message: 'supervisor',
      expectedVersion: 4,
    });
    expect(refine).toMatchObject({ status: 404, body: { code: 'not_found' } });
    const start = await relay(birch, 'POST', 'authoring/conversations', { feature: EQUIPMENT });
    expect(start).toMatchObject({ status: 409, body: { code: 'not_installed' } });
  });

  it('changed nothing live: installations, generation, records and pages', async () => {
    expect(await live()).toEqual(liveBefore);
    const listed = await eachform('publisher', 'publication', 'list', ...APP_ENV);
    expect(prop(listed, 'requests')).toEqual([]);
    const supervisor = await sessionCookie(USERS.acmeSupervisor.email);
    const page = await call('POST', '/api/eachform/pages', {
      base: stack().appUrl,
      headers: browserHeaders(supervisor),
      body: { surface: 'custom.page', slug: 'equipment-out-of-service', pageContext: {} },
    });
    expect(page.status).toBe(404);
  });

  it('refuses to continue on a base the provider changed, keeping the draft', async () => {
    const admin = await sessionCookie(USERS.acmeAdmin.email);
    // The provider installs revision 1.1.0 for tenant A: the conversation's base (1.0.0) is stale.
    const next = await publishPlan(EQUIPMENT, 'revisions/equipment-management-1.1.0.plan.json');
    const before = await generation();
    await install('tenant-a', next, ['jobs.read'], 'equipment=create,list,read,update');
    await nextGeneration(before);
    const shown = await relay(admin, 'GET', `authoring/conversations/${conversation}`);
    expect(prop(shown.body, 'conversation', 'current')).toBe(false);
    expect(prop(shown.body, 'notice')).toEqual(
      expect.stringContaining('changed after this conversation started'),
    );
    expect(prop(shown.body, 'draft', 'version')).toBe(1);
    const refused = await relay(admin, 'POST', `authoring/conversations/${conversation}/turns`, {
      message: 'Rename the navigation label',
      expectedVersion: 4,
    });
    expect(refused).toMatchObject({
      status: 409,
      body: { code: 'stale_base', message: expect.stringContaining('revision 1.0.0') },
    });
    // A new conversation starts from the revision installed now.
    const fresh = await relay(admin, 'POST', 'authoring/conversations', { feature: EQUIPMENT });
    expect(fresh.status).toBe(201);
    expect(prop(fresh.body, 'conversation', 'base', 'version')).toBe('1.1.0');
    expect(prop(fresh.body, 'installed', 'version')).toBe('1.1.0');
  });
});
