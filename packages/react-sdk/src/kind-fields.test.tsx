// The field kinds (ADR-0035) in a slot with the default adapters: what each input shows and
// submits, the shared checks with their messages, keyboard entry and accessible names and
// descriptions, and the formatted key-value displays.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { DefaultKeyValue } from './components.tsx';
import { asRecord, formNode, panel, treeWith } from './test-fixtures.ts';
import { harness, refreshedAnswer, renderSlot } from './test-harness.ts';
import { validateTree } from './validate.ts';
import { formatKind } from './value-format.ts';

afterEach(cleanup);

const href = (entity: string, id: string): string => `/${entity}s/${encodeURIComponent(id)}`;
const throwing = (): string => {
  throw new Error('host bug');
};
const tree = (node: unknown, data: Record<string, unknown> = {}): unknown =>
  treeWith(formNode([node]), { inspection: RECORD_SOURCE, ...data });

const USERS = {
  items: [
    { id: 'u1', name: 'Ada Lovelace' },
    { id: 'u2', name: 'Grace Hopper' },
  ],
};
const OPTIONS = { items: { bind: 'data.refUser.items' }, value: 'id', label: 'name' };
const RECORD_SOURCE = { record: { collection: 'inspections', id: { bind: 'slot.jobId' } } };

function kindsPanel(stored: Record<string, unknown> = { version: 2 }): Record<string, unknown> {
  return panel({
    tree: treeWith(
      formNode(
        [
          {
            type: 'dateInput',
            name: 'dueDate',
            label: 'Due date',
            value: { bind: 'data.inspection.body.dueDate' },
          },
          { type: 'dateTimeInput', name: 'startsAt', label: 'Starts' },
          {
            type: 'moneyInput',
            name: 'estimate',
            label: 'Estimate',
            currency: 'USD',
            min: 0,
            value: { bind: 'data.inspection.body.estimate' },
          },
          { type: 'textArea', name: 'notes', label: 'Notes', maxLength: 20 },
          {
            type: 'referenceSelect',
            name: 'assignee',
            label: 'Assignee',
            entity: 'user',
            options: OPTIONS,
            value: { bind: 'data.inspection.body.assignee' },
          },
        ],
        { submitLabel: 'Save task' },
      ),
      { inspection: RECORD_SOURCE, refUser: { resource: 'users.list', input: {} } },
    ),
    data: { inspection: asRecord(stored), refUser: USERS },
  });
}

describe('field kind inputs', () => {
  it('start from the stored values in their own control forms', async () => {
    renderSlot(
      harness([
        kindsPanel({ version: 2, dueDate: '2026-12-31', estimate: 125_050, assignee: 'u2' }),
      ]),
    );
    const due = await screen.findByLabelText('Due date');
    expect(due).toHaveProperty('type', 'date');
    expect(due).toHaveProperty('value', '2026-12-31');
    expect(screen.getByLabelText('Estimate')).toHaveProperty('value', '1250.50');
    expect(screen.getByRole('combobox', { name: 'Assignee' })).toHaveProperty('value', 'u2');
    expect(screen.getByLabelText('Starts')).toHaveProperty('type', 'datetime-local');
  });

  it('submit a calendar date, a UTC instant, minor units, text and an id', async () => {
    const h = harness([kindsPanel()]);
    renderSlot(h);
    const user = userEvent.setup();
    await screen.findByLabelText('Due date');
    h.answer(refreshedAnswer(null));
    // Native date and time controls take typed values; jsdom has no segmented editor.
    await user.type(screen.getByLabelText('Due date'), '2027-01-15');
    await user.type(screen.getByLabelText('Starts'), '2027-01-15T09:30');
    await user.type(screen.getByLabelText('Estimate'), '1,250.5');
    await user.type(screen.getByLabelText('Notes'), 'Bring a ladder');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Assignee' }), 'u1');
    await user.click(screen.getByRole('button', { name: 'Save task' }));
    await waitFor(() => expect(h.submits()).toHaveLength(1));
    const values = h.submits()[0]?.['values'];
    expect(values).toMatchObject({
      dueDate: '2027-01-15',
      estimate: 125_050,
      notes: 'Bring a ladder',
      assignee: 'u1',
    });
    const startsAt: unknown = Reflect.get(values ?? {}, 'startsAt');
    expect(startsAt).toMatch(/^2027-01-1[45]T\d{2}:\d{2}:00\.000Z$/);
    expect(new Date(String(startsAt)).getHours()).toBe(9);
  });

  it('clear an emptied date, amount or reference of a saved record with null', async () => {
    const h = harness([kindsPanel({ version: 2, dueDate: '2026-12-31', estimate: 125_050 })]);
    renderSlot(h);
    const user = userEvent.setup();
    await user.clear(await screen.findByLabelText('Due date'));
    await user.clear(screen.getByLabelText('Estimate'));
    h.answer(refreshedAnswer(null));
    await user.click(screen.getByRole('button', { name: 'Save task' }));
    await waitFor(() => expect(h.submits()).toHaveLength(1));
    // The server removes them, or refuses a required one ("This field is required.").
    expect(h.submits()[0]?.['values']).toEqual({
      dueDate: null,
      startsAt: null,
      estimate: null,
      notes: '',
      assignee: null,
    });
  });

  it('leave out empty dates, amounts and references of a form creating a record', async () => {
    const creating = kindsPanel();
    const form = Reflect.get(
      Reflect.get(Reflect.get(creating, 'tree') ?? {}, 'root') ?? {},
      'submit',
    );
    expect(form).toHaveProperty('saveRecord');
    Reflect.set(form ?? {}, 'createRecord', { collection: 'inspections' });
    Reflect.deleteProperty(form ?? {}, 'saveRecord');
    const h = harness([creating]);
    renderSlot(h);
    const user = userEvent.setup();
    await screen.findByLabelText('Due date');
    h.answer(refreshedAnswer(null));
    await user.click(screen.getByRole('button', { name: 'Save task' }));
    await waitFor(() => expect(h.submits()).toHaveLength(1));
    expect(h.submits()[0]?.['values']).toEqual({ notes: '' });
  });

  it('refuse what the server refuses, with the same messages, and describe the error', async () => {
    const h = harness([kindsPanel()]);
    renderSlot(h);
    const user = userEvent.setup();
    await screen.findByLabelText('Due date');
    await user.type(screen.getByLabelText('Estimate'), '12.345');
    await user.type(screen.getByLabelText('Notes'), 'x'.repeat(25));
    await user.click(screen.getByRole('button', { name: 'Save task' }));
    const estimate = screen.getByLabelText('Estimate');
    await waitFor(() => expect(estimate.getAttribute('aria-invalid')).toBe('true'));
    expect(screen.getByText('Use at most 2 decimal places.')).toBeTruthy();
    expect(h.submits()).toHaveLength(0);
    // The error first, then the currency hint.
    const ids = (estimate.getAttribute('aria-describedby') ?? '').split(' ');
    expect(document.getElementById(ids[0] ?? '')?.textContent).toBe(
      'Use at most 2 decimal places.',
    );
    expect(document.getElementById(ids[1] ?? '')?.textContent).toBe(
      'Currency: US Dollar (USD), up to 2 decimal places',
    );
    // The first invalid field has focus.
    expect(document.activeElement).toBe(estimate);
  });

  it('name the time zone next to a date and time', async () => {
    renderSlot(harness([kindsPanel()]));
    const starts = await screen.findByLabelText('Starts');
    const hint = document.getElementById(starts.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toMatch(/^Your time zone: /);
  });

  it('count characters once most of a text area is used', async () => {
    renderSlot(harness([kindsPanel()]));
    const user = userEvent.setup();
    const notes = await screen.findByLabelText('Notes');
    expect(notes.tagName).toBe('TEXTAREA');
    await user.type(notes, 'x'.repeat(16));
    expect(screen.getByText('16 of 20 characters')).toBeTruthy();
  });

  it('offer only the entities the resource returned, by name', async () => {
    renderSlot(harness([kindsPanel()]));
    const select = await screen.findByRole('combobox', { name: 'Assignee' });
    const options = within(select)
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(options).toEqual(['Select…', 'Ada Lovelace', 'Grace Hopper']);
  });
});

describe('field kind displays', () => {
  const scope = { data: { refUser: USERS }, slot: {} };

  it('format each kind', () => {
    expect(formatKind('2026-03-01', { kind: 'date' }, scope).value).toMatch(/2026/);
    expect(formatKind('not a date', { kind: 'date' }, scope).value).toBe('');
    expect(formatKind(125_050, { kind: 'money', currency: 'USD' }, scope).value).toMatch(
      /1,?250\.50/,
    );
    expect(formatKind(12.5, { kind: 'money', currency: 'USD' }, scope).value).toBe('');
    expect(formatKind('line 1\nline 2', { kind: 'longText' }, scope)).toEqual({
      kind: 'longText',
      value: 'line 1\nline 2',
    });
    const reference = { kind: 'reference', entity: 'user', options: OPTIONS } as const;
    expect(formatKind('u2', reference, scope)).toEqual({
      kind: 'reference',
      value: 'Grace Hopper',
    });
    expect(formatKind('u9', reference, scope).value).toBe('u9');
    expect(formatKind('u1', reference, scope, href).href).toBe('/users/u1');
    expect(formatKind('u1', reference, scope, throwing).href).toBeUndefined();
  });

  it('show a choice by its label with its value for styling, and a value it does not name in words', () => {
    const choice = { kind: 'choice', labels: { high: 'High', low: 'Low' } } as const;
    expect(formatKind('high', choice, scope)).toEqual({
      kind: 'choice',
      value: 'High',
      choice: 'high',
    });
    // Added by the host since the tree was lowered: in words, never the stored code.
    expect(formatKind('on_hold', choice, scope)).toEqual({
      kind: 'choice',
      value: 'On hold',
      choice: 'on_hold',
    });
    expect(formatKind('constructor', choice, scope).value).toBe('Constructor');
    expect(formatKind('Acme Ltd', choice, scope).value).toBe('Acme Ltd');
    expect(formatKind(3, choice, scope)).toEqual({ kind: 'choice', value: '' });
  });

  it('link a reference only to the host URL, as text', async () => {
    const { render } = await import('@testing-library/react');
    render(
      <DefaultKeyValue
        items={[
          { label: 'Assignee', value: 'Ada Lovelace', kind: 'reference', href: '/users/u1' },
          { label: 'Estimate', value: '$12.00', kind: 'money' },
        ]}
      />,
    );
    expect(screen.getByRole('link', { name: 'Ada Lovelace' }).getAttribute('href')).toBe(
      '/users/u1',
    );
    expect(screen.getByText('$12.00').getAttribute('data-kind')).toBe('money');
  });
});

describe('field kind validation in the browser', () => {
  it.each([
    [
      'an undeclared options key',
      { type: 'referenceSelect', name: 'a', label: 'A', entity: 'user', options: OPTIONS },
      'undeclared_data',
    ],
    [
      'options from the slot',
      {
        type: 'referenceSelect',
        name: 'a',
        label: 'A',
        entity: 'user',
        options: { ...OPTIONS, items: { bind: 'slot.users' } },
      },
      'bad_bind',
    ],
    [
      'a fractional amount bound',
      { type: 'moneyInput', name: 'a', label: 'A', currency: 'USD', min: 0.5 },
      'bad_number',
    ],
    [
      'min above max',
      { type: 'moneyInput', name: 'a', label: 'A', currency: 'USD', min: 5, max: 1 },
      'bad_number',
    ],
    [
      'a lower-case currency',
      { type: 'moneyInput', name: 'a', label: 'A', currency: 'usd' },
      'bad_string',
    ],
    [
      'a long text area',
      { type: 'textArea', name: 'a', label: 'A', maxLength: 10_001 },
      'bad_number',
    ],
    [
      'an unknown member',
      { type: 'dateInput', name: 'a', label: 'A', min: '2026-01-01' },
      'unknown_key',
    ],
    [
      'a choice format without labels',
      {
        type: 'keyValue',
        items: [{ label: 'A', value: 'x', format: { kind: 'choice', labels: {} } }],
      },
      'too_many_items',
    ],
    [
      'a choice label that is not a message',
      {
        type: 'keyValue',
        items: [{ label: 'A', value: 'x', format: { kind: 'choice', labels: { x: 3 } } }],
      },
      'bad_type',
    ],
  ])('refuse %s', (_name, node, code) => {
    expect(validateTree(tree(node))).toMatchObject({ ok: false, code });
  });

  it('accept the kinds and formats', () => {
    const data = { refUser: { resource: 'users.list', input: {} } };
    expect(
      validateTree(
        tree(
          { type: 'referenceSelect', name: 'a', label: 'A', entity: 'user', options: OPTIONS },
          data,
        ),
      ).ok,
    ).toBe(true);
    const labels = { high: 'High', 'two words': 'Two words' };
    expect(
      validateTree(
        tree({
          type: 'keyValue',
          items: [{ label: 'A', value: 'x', format: { kind: 'choice', labels } }],
        }),
      ).ok,
    ).toBe(true);
  });
});
