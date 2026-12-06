// @vitest-environment jsdom
// Turns as they happen (E3-b): provisional changes while Studio works, Stop, a dropped connection
// that was never saved (Retry with a new turn id), a reload mid-turn, and edit mode with Undo.

import { act, cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isRecord } from './request.ts';
import { EachformStudio } from './studio.tsx';
import { BOOTSTRAP, connectedRoutes, conversationView, stubRelay } from './test-relay.ts';
import type { RelayCall, RelayRoutes } from './test-relay.ts';

const ID = '0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b';
const BASE = `authoring/conversations/${ID}`;
const UNDOABLE = '5f0c6a2e-1b3d-4c5e-8f9a-0b1c2d3e4f50';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem(
    'eachform.studio.conversations',
    JSON.stringify({ [`${BOOTSTRAP.instance}:equipment-management`]: ID }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const field = (key: string, label: string, name: string) => ({
  key,
  label,
  kind: 'display',
  field: name,
  entry: { label, value: { field: name } },
});

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError('Expected an object');
  return value;
}

/** Draft 1 with an outline (edit mode) and a change Undo takes back. */
function editable(version = 3): Record<string, unknown> {
  const base = record(conversationView());
  const view = {
    ...base,
    conversation: record(base['conversation']),
    draft: record(base['draft']),
  };
  return {
    ...view,
    conversation: { ...view.conversation, version },
    draft: {
      ...view.draft,
      outline: {
        pages: [
          {
            id: 'out-of-service',
            title: 'Out-of-service equipment',
            audience: null,
            navigation: 'Equipment',
            views: [
              {
                id: 'view',
                kind: 'list',
                title: null,
                collection: 'equipment',
                fields: [
                  field('field:name', 'Name', 'name'),
                  field('field:serial', 'Serial', 'serial'),
                  field('field:status', 'Status', 'status'),
                ],
                hidden: [field('field:notes', 'Notes', 'notes')],
                canAddField: true,
                requiredAllowed: false,
              },
            ],
          },
        ],
        roles: [
          { value: 'admin', label: 'Admins' },
          { value: 'supervisor', label: 'Supervisors' },
        ],
      },
    },
    undo: { turnId: UNDOABLE, changes: ['Added the page “Out-of-service equipment”'] },
  };
}

/** A turn's event stream the test writes to. */
function stream() {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let id = 0;
  const body = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started;
    },
  });
  return {
    response: new Response(body, {
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }),
    send(name: string, data: unknown) {
      id += 1;
      controller?.enqueue(
        encoder.encode(`id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`),
      );
    },
    close: () => controller?.close(),
  };
}

function routes(extra: RelayRoutes): RelayRoutes {
  return connectedRoutes({ [`GET ${BASE}`]: { body: editable() }, ...extra });
}

async function openDraft(): Promise<void> {
  await userEvent.click(
    await screen.findByRole('button', { name: 'Continue changing Equipment management' }),
  );
  await screen.findByText('Draft 1 adds a page.');
  // Opening the Editor moves focus to its heading; type only once it has.
  await vi.waitFor(() => expect(document.activeElement?.tagName).toBe('H2'));
}

async function ask(text: string): Promise<void> {
  await userEvent.type(screen.getByLabelText('Describe a change'), text);
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
}

const sent = (calls: RelayCall[], path: string) =>
  calls.filter((call) => call.method === 'POST' && call.path === path);

describe('a request while Studio works', () => {
  it('shows changes as they are made, not saved, until Studio saves them', async () => {
    const events = stream();
    const calls = stubRelay(routes({ [`POST ${BASE}/turns`]: { raw: events.response } }));
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    await ask('Add an asset tag');

    const working = await screen.findByTestId('authoring-working');
    await act(async () => {
      events.send('status', { turnId: 'x', text: 'Looking at the equipment records' });
      events.send('ops', {
        turnId: 'x',
        lines: ['Added field “Asset tag”'],
        planDigest: 'sha256:e',
        preview: null,
      });
    });
    await within(working).findByText('Added field “Asset tag”');
    expect(
      within(working).getByRole('list', { name: 'Changes so far, not saved yet' }),
    ).toBeDefined();
    expect(screen.getByRole('button', { name: 'Publish' })).toHaveProperty('disabled', true);
    expect(screen.getByTestId('authoring-stop')).toBeDefined();
    expect(sent(calls, `${BASE}/turns`)[0]?.headers['accept']).toBe('text/event-stream');

    const saved = record(conversationView());
    const before = Array.isArray(saved['turns']) ? saved['turns'] : [];
    await act(async () => {
      events.send('saved', {
        turnId: 'x',
        view: {
          ...editable(4),
          turns: [
            ...before,
            {
              seq: 3,
              from: 'admin',
              kind: 'message',
              text: 'Add an asset tag',
              options: [],
              details: [],
            },
            {
              seq: 4,
              from: 'studio',
              kind: 'draft',
              text: 'Added an asset tag.',
              options: [],
              details: [],
              changes: ['Added field “Asset tag”'],
            },
          ],
        },
      });
      events.close();
    });
    await screen.findByText('Added an asset tag.');
    expect(screen.queryByTestId('authoring-working')).toBeNull();
    expect(screen.getByRole('list', { name: 'What changed' }).textContent).toContain('Asset tag');
    expect(sessionStorage.length).toBe(0);
  });

  it('stops a request: nothing is saved and the request is back in the box', async () => {
    const events = stream();
    const routing = routes({ [`POST ${BASE}/turns`]: { raw: events.response } });
    const calls = stubRelay(routing);
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    await ask('Add an asset tag');
    await screen.findByTestId('authoring-working');
    const turnId = String(record(sent(calls, `${BASE}/turns`)[0]?.body)['turnId']);
    routing[`POST ${BASE}/turns/${turnId}/stop`] = {
      body: { turnId, status: 'failed', failure: 'stopped' },
    };

    await userEvent.click(screen.getByTestId('authoring-stop'));
    expect((await screen.findByTestId('turn-outcome')).textContent).toContain(
      'Stopped. Studio didn’t change your draft.',
    );
    expect(screen.queryByTestId('authoring-working')).toBeNull();
    expect(screen.getByLabelText('Describe a change')).toHaveProperty('value', 'Add an asset tag');
  });

  it('says a dropped request was not saved, and retries it with a new turn id', async () => {
    const events = stream();
    let posts = 0;
    const routing: RelayRoutes = routes({});
    routing[`POST ${BASE}/turns`] = (call) => {
      posts += 1;
      const turnId = String(record(call.body)['turnId']);
      routing[`GET ${BASE}/turns/${turnId}`] = {
        body: { turnId, status: 'missing', streaming: false },
      };
      return posts === 1 ? { raw: events.response } : { body: editable(4) };
    };
    const calls = stubRelay(routing);
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    await ask('Add an asset tag');
    await screen.findByTestId('authoring-working');
    await act(async () => {
      events.send('status', { turnId: 'x', text: 'Looking at the equipment records' });
      events.close();
    });
    const outcome = await screen.findByTestId('turn-outcome');
    expect(outcome.textContent).toContain('Studio’s last change wasn’t saved.');
    expect(outcome.textContent).toContain('You asked: Add an asset tag');

    await userEvent.click(within(outcome).getByRole('button', { name: 'Retry' }));
    await vi.waitFor(() => expect(posts).toBe(2));
    const [first, second] = sent(calls, `${BASE}/turns`).map((call) => record(call.body));
    expect(second?.['message']).toBe('Add an asset tag');
    expect(second?.['turnId']).not.toBe(first?.['turnId']);
  });

  it('after a reload, finds out the request it waited for was saved', async () => {
    const turnId = '9a8b7c6d-1b3d-4c5e-8f9a-0b1c2d3e4f50';
    sessionStorage.setItem(
      `eachform.studio.turn.${ID}`,
      JSON.stringify({ turnId, text: 'Add an asset tag' }),
    );
    const calls = stubRelay(
      routes({
        [`GET ${BASE}/turns/${turnId}`]: { body: { turnId, status: 'saved', streaming: false } },
      }),
    );
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    await vi.waitFor(() => expect(sessionStorage.length).toBe(0));
    expect(screen.queryByTestId('authoring-working')).toBeNull();
    expect(calls.filter((call) => call.path === BASE).length).toBeGreaterThanOrEqual(2);
  });
});

describe('edit mode', () => {
  it('renames, hides and reorders fields, each as one saved edit', async () => {
    const calls = stubRelay(routes({ [`POST ${BASE}/ops`]: { status: 201, body: editable(4) } }));
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    await userEvent.click(screen.getByRole('tab', { name: 'Preview' }));
    await userEvent.click(screen.getByTestId('authoring-edit'));
    const panel = await screen.findByTestId('edit-panel');

    await userEvent.click(within(panel).getByRole('button', { name: 'Rename field “Serial”' }));
    const box = within(panel).getByLabelText('New name for field “Serial”');
    await userEvent.clear(box);
    await userEvent.type(box, 'Serial number{Enter}');
    await vi.waitFor(() => expect(sent(calls, `${BASE}/ops`)).toHaveLength(1));
    const rename = record(sent(calls, `${BASE}/ops`)[0]?.body);
    expect(rename).toMatchObject({
      expectedVersion: 3,
      ops: {
        opsVersion: 1,
        ops: [
          { op: 'setFieldLabel', collection: 'equipment', field: 'serial', label: 'Serial number' },
        ],
      },
    });
    expect(rename['turnId']).toMatch(/^[0-9a-f-]{36}$/);

    await userEvent.click(within(panel).getByRole('button', { name: 'Hide Status' }));
    await vi.waitFor(() => expect(sent(calls, `${BASE}/ops`)).toHaveLength(2));
    expect(sent(calls, `${BASE}/ops`)[1]?.body).toMatchObject({
      ops: {
        ops: [
          {
            op: 'setViewFields',
            page: 'out-of-service',
            view: 'view',
            fields: [{ label: 'Name' }, { label: 'Serial' }],
          },
        ],
      },
    });

    // Keyboard: pick up Name, move it down one, drop it.
    const handle = within(panel).getByRole('button', { name: /^Move Name/ });
    handle.focus();
    await userEvent.keyboard(' ');
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard(' ');
    await vi.waitFor(() => expect(sent(calls, `${BASE}/ops`)).toHaveLength(3));
    expect(sent(calls, `${BASE}/ops`)[2]?.body).toMatchObject({
      ops: {
        ops: [
          {
            op: 'setViewFields',
            fields: [{ label: 'Serial' }, { label: 'Name' }, { label: 'Status' }],
          },
        ],
      },
    });
  });

  it('adds a field and sets who can see a page', async () => {
    const calls = stubRelay(routes({ [`POST ${BASE}/ops`]: { status: 201, body: editable(4) } }));
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    await userEvent.click(screen.getByRole('tab', { name: 'Preview' }));
    await userEvent.click(screen.getByTestId('authoring-edit'));
    const panel = await screen.findByTestId('edit-panel');

    await userEvent.click(within(panel).getByRole('button', { name: /Add a field/ }));
    await userEvent.type(within(panel).getByLabelText('Name'), 'Asset tag');
    expect(within(panel).getByLabelText('Required')).toHaveProperty('disabled', true);
    await userEvent.click(within(panel).getByRole('button', { name: 'Add field' }));
    await vi.waitFor(() => expect(sent(calls, `${BASE}/ops`)).toHaveLength(1));
    expect(sent(calls, `${BASE}/ops`)[0]?.body).toMatchObject({
      ops: {
        ops: [
          {
            op: 'addField',
            collection: 'equipment',
            field: 'assetTag',
            label: 'Asset tag',
            schema: { type: 'string', maxLength: 200 },
            showIn: [{ page: 'out-of-service', view: 'view' }],
          },
        ],
      },
    });

    await userEvent.click(within(panel).getByRole('button', { name: /Who can see this\?/ }));
    await userEvent.click(within(panel).getByLabelText('Only these roles'));
    await userEvent.click(within(panel).getByLabelText('Supervisors'));
    await userEvent.click(within(panel).getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(sent(calls, `${BASE}/ops`)).toHaveLength(2));
    expect(sent(calls, `${BASE}/ops`)[1]?.body).toMatchObject({
      ops: { ops: [{ op: 'setAudience', page: 'out-of-service', roles: ['supervisor'] }] },
    });
  });

  it('undoes the last change, and shows why an edit was refused', async () => {
    const routing = routes({});
    routing[`POST ${BASE}/ops`] = (call) =>
      'undo' in record(call.body)
        ? { status: 201, body: editable(4) }
        : {
            status: 409,
            body: {
              code: 'edit_refused',
              message: 'Studio couldn’t make that change: the field is gone.',
            },
          };
    const calls = stubRelay(routing);
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    await userEvent.click(screen.getByRole('tab', { name: 'Preview' }));
    await userEvent.click(
      screen.getByRole('button', { name: 'Undo: Added the page “Out-of-service equipment”' }),
    );
    await vi.waitFor(() => expect(sent(calls, `${BASE}/ops`)).toHaveLength(1));
    expect(sent(calls, `${BASE}/ops`)[0]?.body).toMatchObject({ undo: { turnId: UNDOABLE } });

    await userEvent.click(screen.getByRole('tab', { name: 'Preview' }));
    await userEvent.click(screen.getByTestId('authoring-edit'));
    const panel = await screen.findByTestId('edit-panel');
    await userEvent.click(within(panel).getByRole('button', { name: 'Hide Name' }));
    expect((await screen.findByTestId('turn-outcome')).textContent).toContain('the field is gone');
    // Said beside the edit controls too, on the Preview tab the admin is on, and focused.
    const beside = within(screen.getByTestId('authoring-preview')).getByTestId('edit-refused');
    expect(beside.getAttribute('role')).toBe('alert');
    expect(beside.textContent).toBe('Studio couldn’t make that change: the field is gone.');
    expect(document.activeElement).toBe(beside);
  });
});

/** Draft 1, then a turn Studio could not make (a completion rule), as the relay shows it. */
function refused(): Record<string, unknown> {
  const view = editable();
  const turns = Array.isArray(view['turns']) ? view['turns'] : [];
  return {
    ...view,
    turns: [
      ...turns,
      {
        seq: 90,
        from: 'studio',
        kind: 'invalid',
        text: 'Studio can’t add rules that block an action in the app yet. Your draft is unchanged. Ask FieldOps to add this rule for you, or ask Studio for a page or a list that tracks it instead.',
        options: [],
        details: [],
        changes: [],
        turnId: null,
        technical: [
          'Studio’s draft did not pass the final checks (Studio cannot build completion rules (guards) yet).',
          'authoring.guards_unavailable: Studio cannot build completion rules (guards) yet',
        ],
      },
    ],
  };
}

describe('a change Studio could not make', () => {
  it('reads in plain words, with the checker’s own words only for provider staff', async () => {
    stubRelay(connectedRoutes({ [`GET ${BASE}`]: { body: refused() } }));
    render(<EachformStudio provider="FieldOps" />);
    await openDraft();
    const turn = screen.getAllByTestId('authoring-turn').at(-1);
    if (!turn) throw new Error('no turn');
    expect(within(turn).getByText('Studio couldn’t make this change')).toBeTruthy();
    expect(within(turn).getByText(/Ask FieldOps to add this rule/)).toBeTruthy();
    expect(within(turn).queryByTestId('technical-details')).toBeNull();
    expect(turn.textContent).not.toMatch(/guards|`/);
  });

  it('keeps the precise explanation under Technical details when the host shows them', async () => {
    stubRelay(connectedRoutes({ [`GET ${BASE}`]: { body: refused() } }));
    render(<EachformStudio provider="FieldOps" showTechnicalDetails />);
    await openDraft();
    const turn = screen.getAllByTestId('authoring-turn').at(-1);
    if (!turn) throw new Error('no turn');
    const technical = within(turn).getByTestId('technical-details');
    expect(technical.textContent).toMatch(/authoring\.guards_unavailable/);
  });
});
