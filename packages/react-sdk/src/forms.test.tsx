// Forms, fields, lists and action buttons end to end in the browser: a FeatureSlot backed by the
// real browser client and a routed fake fetch (test-harness.ts).
//
// `then` is the wire name of a `when` node's branch; these objects are never awaited.
/* oxlint-disable unicorn/no-thenable */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import type {
  ButtonProps,
  CheckboxProps,
  ConfirmDialogProps,
  FormProps,
  HostComponents,
  InputProps,
  ListItemProps,
  ListProps,
  SelectProps,
  SubmitStatusProps,
} from './components.tsx';
import { evaluate } from './expressions.ts';
import type { Scope } from './expressions.ts';
import { checkValues, collectFields, expectedVersionFor, initialValue } from './forms.tsx';
import type { FieldNode, FormNode, JsonObject, UiTree } from './protocol.ts';
import {
  INSPECTION_SOURCE,
  JOB_REQUEST,
  asRecord,
  buttonNode,
  checkboxNode,
  formNode,
  inspectionPanel,
  inspectionTree,
  panel,
  treeWith,
} from './test-fixtures.ts';
import { deferred, harness, json, problem, refreshedAnswer, renderSlot } from './test-harness.ts';
import { validatePanel, validateTree } from './validate.ts';

afterEach(cleanup);

// Plain DOM reads instead of jest-dom matchers (not a dependency of this package).
const attr = (element: Element | null | undefined, name: string): string | null =>
  element?.getAttribute(name) ?? null;
const isChecked = (element: HTMLElement): boolean =>
  element instanceof HTMLInputElement && element.checked;
const isDisabled = (element: HTMLElement): boolean =>
  (element instanceof HTMLInputElement || element instanceof HTMLButtonElement) && element.disabled;
const valueOf = (element: HTMLElement): string =>
  element instanceof HTMLInputElement || element instanceof HTMLSelectElement ? element.value : '';
const textOf = (element: Element | null | undefined): string => element?.textContent ?? '';
/** The text of the elements `aria-describedby` points at, as a screen reader reads it. */
const descriptionOf = (element: HTMLElement): string =>
  (attr(element, 'aria-describedby') ?? '')
    .split(/\s+/)
    .map((id) => textOf(document.getElementById(id)))
    .join(' ')
    .trim();

/** The stored inspection ({@link asRecord} shorthand: version 3, body photos and wiring). */
const RECORD = { version: 3, photos: false, wiring: true };

/** A panel whose tree is `root` with the job resource and the inspection record. */
function panelWith(
  root: unknown,
  job: Record<string, unknown> = {},
  record: Record<string, unknown> | null = RECORD,
): Record<string, unknown> {
  return panel({
    tree: treeWith(root, { job: JOB_REQUEST, inspection: INSPECTION_SOURCE }),
    data: { job, inspection: record === null ? null : asRecord(record) },
  });
}

/** The inspection panel, refreshed after a save: the record is at `version`, with a note. */
function refreshed(version: number, photos: boolean): Record<string, unknown> {
  return panel({
    tree: inspectionTree([{ type: 'text', value: { bind: 'data.inspection.body.savedNote' } }]),
    data: {
      inspection: asRecord({
        ...RECORD,
        version,
        photos,
        savedNote: `Saved as version ${String(version)}`,
      }),
    },
  });
}

const submitButton = (): HTMLElement => screen.getByRole('button', { name: 'Save checklist' });

describe('fields render through the default adapters', () => {
  it('renders checkboxes with labels and values from the record', async () => {
    renderSlot(harness([inspectionPanel(RECORD)]));
    const photos = await screen.findByRole('checkbox', { name: 'Photos uploaded' });
    expect(isChecked(photos)).toBe(false);
    expect(isChecked(screen.getByRole('checkbox', { name: 'Wiring checked' }))).toBe(true);
    expect(attr(submitButton(), 'type')).toBe('submit');
    expect(attr(photos.closest('form'), 'novalidate')).toBe('');
  });

  it('starts empty when the record does not exist yet', async () => {
    renderSlot(harness([inspectionPanel(null)]));
    expect(isChecked(await screen.findByRole('checkbox', { name: 'Wiring checked' }))).toBe(false);
  });

  it('renders text and number inputs and selects with their constraints', async () => {
    const root = formNode([
      {
        type: 'input',
        name: 'notes',
        label: 'Notes',
        inputType: 'text',
        maxLength: 20,
        value: { bind: 'data.inspection.body.notes' },
      },
      {
        type: 'input',
        name: 'reading',
        label: 'Reading',
        inputType: 'number',
        min: 0,
        max: 10,
        value: { bind: 'data.inspection.body.reading' },
      },
      {
        type: 'select',
        name: 'outcome',
        label: 'Outcome',
        options: [
          { value: 'pass', label: 'Pass' },
          { value: 'fail', label: 'Fail' },
        ],
        value: { bind: 'data.inspection.body.outcome' },
      },
    ]);
    renderSlot(
      harness([panelWith(root, {}, { ...RECORD, notes: 'Hello', reading: 7.5, outcome: 'fail' })]),
    );
    const notes = await screen.findByRole('textbox', { name: 'Notes' });
    expect(valueOf(notes)).toBe('Hello');
    expect(attr(notes, 'maxlength')).toBe('20');
    const reading = screen.getByRole('spinbutton', { name: 'Reading' });
    expect(valueOf(reading)).toBe('7.5');
    expect(attr(reading, 'min')).toBe('0');
    expect(attr(reading, 'max')).toBe('10');
    const outcome = screen.getByRole('combobox', { name: 'Outcome' });
    expect(valueOf(outcome)).toBe('fail');
    expect(
      within(outcome)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Select…', 'Pass', 'Fail']);
    expect(screen.getByRole('button', { name: 'Submit' })).toBeTruthy();
  });

  it('renders lists with item scope, nothing for a non-array and at most 100 items', async () => {
    const lines = Array.from({ length: 150 }, (_, i) => ({ name: `Line ${String(i)}`, qty: i }));
    const item = {
      type: 'stack',
      children: [
        { type: 'text', value: { bind: 'item.name' } },
        {
          type: 'when',
          test: { gt: [{ bind: 'item.qty' }, 98] },
          then: { type: 'badge', value: 'Large' },
        },
      ],
    };
    const root = {
      type: 'stack',
      children: [
        { type: 'list', items: { bind: 'data.job.lines' }, item },
        { type: 'list', items: { bind: 'data.job.status' }, item },
      ],
    };
    renderSlot(harness([panelWith(root, { lines, status: 'open' })]));
    const [full, ...others] = await screen.findAllByRole('list');
    const items = within(full ?? document.body).getAllByRole('listitem');
    expect(items).toHaveLength(100);
    expect(textOf(items[0])).toContain('Line 0');
    expect(textOf(items[99])).toContain('Line 99Large');
    // A non-array renders as an empty list: no items, and the default says so.
    expect(others).toHaveLength(0);
    expect(screen.getByText('Nothing to show yet.')).toBeDefined();
    expect(screen.queryByText('Line 100')).toBeNull();
  });

  it('renders an action button as a plain button', async () => {
    renderSlot(harness([panelWith(buttonNode())]));
    expect(attr(await screen.findByRole('button', { name: 'Approve' }), 'type')).toBe('button');
  });
});

describe('host adapters', () => {
  it('override every new component with typed props', async () => {
    const seen: Record<string, unknown[]> = {};
    const spy =
      <P extends object>(name: string, render: (props: P) => React.ReactNode) =>
      (props: P): React.ReactNode => {
        (seen[name] ??= []).push(props);
        return render(props);
      };
    const components: Partial<HostComponents> = {
      Form: spy<FormProps>('Form', ({ id, onSubmit, children }) => (
        <form
          id={id}
          data-host="form"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          {children}
        </form>
      )),
      Checkbox: spy<CheckboxProps>('Checkbox', ({ id, label, checked, onChange }) => (
        <label data-host="checkbox">
          <input
            id={id}
            type="checkbox"
            checked={checked}
            onChange={(e) => onChange(e.currentTarget.checked)}
          />
          {label}
        </label>
      )),
      Input: spy<InputProps>('Input', ({ id, label }) => (
        <span id={id} data-host="input">
          {label}
        </span>
      )),
      Select: spy<SelectProps>('Select', ({ id, label }) => (
        <span id={id} data-host="select">
          {label}
        </span>
      )),
      List: spy<ListProps>('List', ({ children }) => <ol data-host="list">{children}</ol>),
      ListItem: spy<ListItemProps>('ListItem', ({ children }) => (
        <li data-host="item">{children}</li>
      )),
      Button: spy<ButtonProps>('Button', ({ id, label, type, onClick }) => (
        <button id={id} type={type} data-host="button" onClick={onClick}>
          {label}
        </button>
      )),
      ConfirmDialog: spy<ConfirmDialogProps>('ConfirmDialog', ({ message, onCancel }) => (
        <dialog open aria-label={message}>
          <button type="button" onClick={onCancel}>
            No
          </button>
        </dialog>
      )),
      SubmitStatus: spy<SubmitStatusProps>('SubmitStatus', ({ id, message }) => (
        <output id={id}>{message}</output>
      )),
    };
    const root = {
      type: 'stack',
      children: [
        formNode([
          checkboxNode('photos', 'Photos uploaded'),
          { type: 'input', name: 'notes', label: 'Notes', inputType: 'text' },
          { type: 'select', name: 'pick', label: 'Pick', options: [{ value: 'a', label: 'A' }] },
        ]),
        {
          type: 'list',
          items: { bind: 'data.job.lines' },
          item: { type: 'text', value: { bind: 'item.name' } },
        },
        buttonNode({ confirm: 'Sure?' }),
      ],
    };
    renderSlot(harness([panelWith(root, { lines: [{ name: 'One' }] })]), components);
    await screen.findByRole('button', { name: 'Approve' });
    expect(document.querySelectorAll('[data-host]')).toHaveLength(8);
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(screen.getByRole('dialog', { name: 'Sure?' })).toBeTruthy();

    expect(seen['Checkbox']?.[0]).toMatchObject({
      name: 'photos',
      label: 'Photos uploaded',
      checked: false,
      disabled: false,
      required: false,
      errorId: expect.stringMatching(/-error$/),
    });
    expect(seen['Input']?.[0]).toMatchObject({ name: 'notes', inputType: 'text', value: '' });
    expect(seen['Select']?.[0]).toMatchObject({
      name: 'pick',
      value: '',
      options: [{ value: 'a', label: 'A' }],
      placeholder: 'Select…',
    });
    expect(seen['List']?.[0]).toMatchObject({ count: 1 });
    expect(seen['Button']).toContainEqual(
      expect.objectContaining({ type: 'submit', label: 'Submit', pending: false }),
    );
    expect(seen['ConfirmDialog']?.[0]).toMatchObject({
      message: 'Sure?',
      confirmLabel: 'Approve',
      cancelLabel: 'Cancel',
    });
    expect(seen['SubmitStatus']?.[0]).toMatchObject({ state: 'idle', message: '' });
    expect(seen['Form']?.[0]).toMatchObject({
      pending: false,
      statusId: expect.stringMatching(/-status$/),
    });
  });
});

/** The root form of a validated tree. */
function rootForm(tree: UiTree): FormNode {
  if (tree.root.type !== 'form') throw new Error('expected a form at the root');
  return tree.root;
}

/** The fields of a validated form holding `children`. */
function fieldsOf(children: unknown[]): FieldNode[] {
  const result = validateTree(treeWith(formNode(children), { inspection: INSPECTION_SOURCE }));
  if (!result.ok) throw new Error(result.message);
  return collectFields(rootForm(result.value).children);
}

/** A render scope whose `inspection` record is `record`. */
const recordScope = (record: JsonObject): Scope => ({ data: { inspection: record }, slot: {} });

describe('form state helpers', () => {
  it('initialises values by field type from bound data, ignoring mismatched types', () => {
    const fields = fieldsOf([
      { type: 'checkbox', name: 'a', label: 'a', value: { bind: 'data.inspection.body.a' } },
      {
        type: 'input',
        name: 'b',
        label: 'b',
        inputType: 'text',
        value: { bind: 'data.inspection.body.b' },
      },
      {
        type: 'input',
        name: 'c',
        label: 'c',
        inputType: 'number',
        value: { bind: 'data.inspection.body.c' },
      },
      {
        type: 'select',
        name: 'd',
        label: 'd',
        options: [{ value: 'x', label: 'X' }],
        value: { bind: 'data.inspection.body.d' },
      },
    ]);
    const good = recordScope({ body: { a: true, b: 'hi', c: 4, d: 'x' } });
    expect(fields.map((field) => initialValue(field, good))).toEqual([true, 'hi', '4', 'x']);
    const odd = recordScope({ body: { a: 'true', b: { x: 1 }, c: '4', d: 'not-an-option' } });
    expect(fields.map((field) => initialValue(field, odd))).toEqual([false, '', '', '']);
  });

  it('checks values like the field constraints and leaves out empty optional ones', () => {
    const fields = fieldsOf([
      { type: 'checkbox', name: 'done', label: 'Done' },
      { type: 'input', name: 'note', label: 'Note', inputType: 'text', maxLength: 3 },
      { type: 'input', name: 'count', label: 'Count', inputType: 'number', min: 1, max: 5 },
      { type: 'select', name: 'pick', label: 'Pick', options: [{ value: 'x', label: 'X' }] },
    ]);
    expect(checkValues(fields, { done: true, note: 'abc', count: ' 2.5 ', pick: 'x' })).toEqual({
      values: { done: true, note: 'abc', count: 2.5, pick: 'x' },
      errors: {},
    });
    expect(checkValues(fields, { done: false, note: '', count: '', pick: '' })).toEqual({
      values: { done: false, note: '' },
      errors: {},
    });
    expect(checkValues(fields, { note: 'a😀cd', count: '0', pick: 'y' }).errors).toEqual({
      note: 'Use at most 3 characters.',
      count: 'Enter 1 or more.',
      pick: 'Choose one of the options.',
    });
    expect(checkValues(fields, { count: '9' }).errors).toEqual({ count: 'Enter 5 or less.' });
    expect(checkValues(fields, { count: 'abc' }).errors).toEqual({ count: 'Enter a number.' });
    // Code points, not UTF-16 units: three emoji fit in maxLength 3.
    expect(checkValues(fields, { note: '😀😀😀' }).errors).toEqual({});
  });

  it('finds expectedVersion through the record source of the saved record', () => {
    const valid = validatePanel(inspectionPanel({ ...RECORD, version: 7 }));
    if (!valid.ok) throw new Error(valid.message);
    const form = rootForm(valid.value.tree);
    expect(expectedVersionFor(form, valid.value)).toBe(7);
    const missing = validatePanel(inspectionPanel(null));
    if (!missing.ok) throw new Error(missing.message);
    expect(expectedVersionFor(form, missing.value)).toBeNull();
    const other: FormNode = { ...form, submit: { saveRecord: { collection: 'other', id: 'x' } } };
    expect(expectedVersionFor(other, valid.value)).toBeNull();
    // A form that saves no record sends no expectedVersion at all.
    const actionOnly: FormNode = { ...form, submit: { thenAction: { name: 'jobs.x', input: {} } } };
    expect(expectedVersionFor(actionOnly, valid.value)).toBeUndefined();
  });

  it('never renders form.* (it resolves to nothing even if a tree had it)', () => {
    expect(
      evaluate({ bind: 'form.photos' }, { data: { form: { photos: true } }, slot: {} }),
    ).toBeNull();
  });
});

describe('submitting', () => {
  it('sends the values with the record version and shows the refreshed panel', async () => {
    const h = harness([inspectionPanel(RECORD)]);
    h.answer(refreshedAnswer(refreshed(4, true)));
    renderSlot(h);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Photos uploaded' }));
    await userEvent.click(submitButton());

    expect(await screen.findByText('Saved as version 4')).toBeTruthy();
    expect(textOf(screen.getByRole('status'))).toContain('Saved.');
    expect(h.submits()).toEqual([
      {
        slot: 'job.details.sidebar',
        slotContext: { jobId: 'job_1' },
        feature: 'installation-compliance',
        panelId: 'inspection-panel',
        formId: 'inspection',
        values: { photos: true, wiring: true },
        expectedVersion: 3,
        idempotencyKey: expect.stringMatching(/^[0-9a-f]{32}$/),
      },
    ]);
    // The next save is a new attempt against the refreshed version.
    h.answer(refreshedAnswer(refreshed(5, false)));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Photos uploaded' }));
    await userEvent.click(submitButton());
    expect(await screen.findByText('Saved as version 5')).toBeTruthy();
    const [first, second] = h.submits();
    expect(second).toMatchObject({ values: { photos: false, wiring: true }, expectedVersion: 4 });
    expect(second?.['idempotencyKey']).not.toBe(first?.['idempotencyKey']);
  });

  it('is pending while in flight and sends a double submit only once', async () => {
    const h = harness([inspectionPanel(RECORD)]);
    const answer = deferred();
    h.answer(answer.promise);
    renderSlot(h);
    const photos = await screen.findByRole('checkbox', { name: 'Photos uploaded' });
    await userEvent.click(submitButton());
    await userEvent.click(submitButton());
    await userEvent.keyboard('{Enter}');

    expect(attr(submitButton(), 'aria-disabled')).toBe('true');
    expect(isDisabled(photos)).toBe(true);
    expect(attr(photos.closest('form'), 'aria-busy')).toBe('true');
    expect(textOf(screen.getByRole('status'))).toContain('Saving…');
    expect(h.submits()).toHaveLength(1);

    await act(async () => answer.resolve(refreshedAnswer(refreshed(4, false))));
    expect(await screen.findByText('Saved as version 4')).toBeTruthy();
    expect(attr(submitButton(), 'aria-disabled')).toBeNull();
    expect(isDisabled(screen.getByRole('checkbox', { name: 'Photos uploaded' }))).toBe(false);
  });

  it('shows "changed elsewhere" on 409 and reloads the panel from the answer', async () => {
    const h = harness([inspectionPanel(RECORD)]);
    const stored = { version: 6, photos: true, wiring: false };
    h.answer(
      problem(409, {
        current: { version: 6, value: { photos: true, wiring: false } },
        panel: inspectionPanel(stored),
      }),
    );
    renderSlot(h);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Photos uploaded' }));
    await userEvent.click(submitButton());

    const alert = await screen.findByRole('alert');
    expect(textOf(alert)).toContain(
      'Someone else changed this record. Reload to see the latest version.',
    );
    // The user's own values stay until they reload.
    expect(isChecked(screen.getByRole('checkbox', { name: 'Photos uploaded' }))).toBe(true);
    expect(isChecked(screen.getByRole('checkbox', { name: 'Wiring checked' }))).toBe(true);

    await userEvent.click(within(alert).getByRole('button', { name: 'Reload' }));
    expect(isChecked(screen.getByRole('checkbox', { name: 'Wiring checked' }))).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('checkbox', { name: 'Photos uploaded' }));
    expect(h.slotRequests()).toBe(1);

    h.answer(refreshedAnswer(refreshed(7, true)));
    await userEvent.click(submitButton());
    await screen.findByText('Saved as version 7');
    expect(h.submits()[1]).toMatchObject({
      expectedVersion: 6,
      values: { photos: true, wiring: false },
    });
  });

  it('refetches the slot on reload when the 409 carries no panel', async () => {
    const h = harness([inspectionPanel(RECORD)]);
    h.answer(problem(409, { detail: 'Changed by Sam a moment ago.' }));
    renderSlot(h);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Photos uploaded' }));
    await userEvent.click(submitButton());
    const alert = await screen.findByRole('alert');
    expect(textOf(alert)).toContain('Someone else changed this record.');

    h.setPanels([inspectionPanel({ ...RECORD, version: 9, photos: true, wiring: false })]);
    await userEvent.click(within(alert).getByRole('button', { name: 'Reload' }));
    await waitFor(() =>
      expect(isChecked(screen.getByRole('checkbox', { name: 'Wiring checked' }))).toBe(false),
    );
    expect(h.slotRequests()).toBe(2);
    expect(isChecked(screen.getByRole('checkbox', { name: 'Photos uploaded' }))).toBe(true);
  });

  it('shows invalid_values field errors on their fields', async () => {
    const h = harness([inspectionPanel(RECORD)]);
    h.answer(
      problem(422, {
        title: 'Invalid values',
        detail: 'One answer needs attention.',
        errors: [
          { field: 'wiring', message: 'Wiring must be checked by an electrician.' },
          { field: 'unknown', message: 'Not a field of this form.' },
        ],
      }),
    );
    renderSlot(h);
    await screen.findByRole('checkbox', { name: 'Photos uploaded' });
    await userEvent.click(submitButton());

    expect(textOf(await screen.findByRole('alert'))).toContain('Check the highlighted fields.');
    const wiring = screen.getByRole('checkbox', { name: 'Wiring checked' });
    expect(attr(wiring, 'aria-invalid')).toBe('true');
    expect(descriptionOf(wiring)).toBe('Wiring must be checked by an electrician.');
    expect(document.activeElement).toBe(wiring);
    expect(
      attr(screen.getByRole('checkbox', { name: 'Photos uploaded' }), 'aria-invalid'),
    ).toBeNull();

    // Editing the field clears its error.
    await userEvent.click(wiring);
    expect(attr(wiring, 'aria-invalid')).toBeNull();
  });

  it('shows a refusal without field errors as a form error', async () => {
    const h = harness([inspectionPanel(RECORD)]);
    h.answer(
      json({ error: 'forbidden' }, 403),
      problem(422, { detail: 'Photos are missing.' }),
      problem(403, {
        code: 'action_blocked',
        detail: 'A guard blocked the action.',
        reasons: [
          { feature: 'installation-compliance', code: 'photos', message: '3 photos required.' },
        ],
      }),
    );
    renderSlot(h);
    await screen.findByRole('checkbox', { name: 'Photos uploaded' });
    // Not a submit-problem: the UI's own text for the status.
    await userEvent.click(submitButton());
    expect(textOf(await screen.findByRole('alert'))).toContain('You are not allowed to do this.');
    await userEvent.click(submitButton());
    await waitFor(() => expect(textOf(screen.getByRole('alert'))).toContain('Photos are missing.'));
    // action_blocked shows the guard's reasons.
    await userEvent.click(submitButton());
    await waitFor(() => expect(textOf(screen.getByRole('alert'))).toContain('3 photos required.'));
  });

  it('shows the refreshed panel a refusal carries (the record was saved, the action failed)', async () => {
    const h = harness([inspectionPanel(RECORD)]);
    h.answer(problem(500, { detail: 'The action failed.', panel: refreshed(4, true) }));
    renderSlot(h);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Photos uploaded' }));
    await userEvent.click(submitButton());
    expect(await screen.findByText('Saved as version 4')).toBeTruthy();
    expect(textOf(screen.getByRole('alert'))).toContain('The action failed.');
  });

  it('reloads the slot when the submit answer says the panel is gone', async () => {
    const h = harness([inspectionPanel(RECORD)]);
    h.answer(refreshedAnswer(null));
    renderSlot(h);
    await screen.findByRole('checkbox', { name: 'Photos uploaded' });
    h.setPanels([]);
    await userEvent.click(submitButton());
    await waitFor(() => expect(h.slotRequests()).toBe(2));
    expect(h.events).toEqual([]);
  });

  it('keeps the values after a network failure and tries again with a new key', async () => {
    const h = harness([inspectionPanel(RECORD)]);
    h.answer(new TypeError('offline'), new TypeError('offline'));
    renderSlot(h);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Photos uploaded' }));
    await userEvent.click(submitButton());

    expect(textOf(await screen.findByRole('alert'))).toContain(
      'Could not reach the server. Your changes are kept; try again.',
    );
    expect(isChecked(screen.getByRole('checkbox', { name: 'Photos uploaded' }))).toBe(true);
    const [first, retry] = h.submits();
    expect(retry?.['idempotencyKey']).toBe(first?.['idempotencyKey']);
    expect(h.events).toEqual([
      expect.objectContaining({
        kind: 'submit_failed',
        message: 'submit failed: network',
        feature: 'installation-compliance',
        panelId: 'inspection-panel',
      }),
    ]);
    // No form values or context in the diagnostic event.
    expect(JSON.stringify(h.events.map(({ error: _error, ...event }) => event))).not.toMatch(
      /photos|job_1/,
    );

    h.answer(refreshedAnswer(refreshed(4, true)));
    await userEvent.click(submitButton());
    await screen.findByText('Saved as version 4');
    const third = h.submits()[2];
    expect(third?.['idempotencyKey']).not.toBe(first?.['idempotencyKey']);
    expect(third).toMatchObject({ values: { photos: true, wiring: true } });
  });

  it('checks values in the browser before sending anything', async () => {
    const root = formNode([
      { type: 'input', name: 'reading', label: 'Reading', inputType: 'number', min: 0, max: 10 },
    ]);
    const h = harness([panelWith(root)]);
    renderSlot(h);
    await userEvent.type(await screen.findByRole('spinbutton', { name: 'Reading' }), '42');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    const reading = screen.getByRole('spinbutton', { name: 'Reading' });
    expect(attr(reading, 'aria-invalid')).toBe('true');
    expect(descriptionOf(reading)).toBe('Enter 10 or less.');
    expect(document.activeElement).toBe(reading);
    expect(textOf(screen.getByRole('alert'))).toContain('Check the highlighted fields.');
    expect(h.submits()).toHaveLength(0);
  });

  it('reloads the slot when the refreshed panel is invalid', async () => {
    const h = harness([inspectionPanel(RECORD)]);
    h.answer(refreshedAnswer({ ...refreshed(4, true), panelId: 'some-other-panel' }));
    renderSlot(h);
    await screen.findByRole('checkbox', { name: 'Photos uploaded' });
    await userEvent.click(submitButton());
    await waitFor(() => expect(h.slotRequests()).toBe(2));
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'invalid_panel' }));
  });

  it('cannot submit through a client without a submit method', async () => {
    const { render } = await import('@testing-library/react');
    const { EachformProvider } = await import('./provider.tsx');
    const { FeatureSlot } = await import('./feature-slot.tsx');
    const client = { fetchSlot: async () => ({ panels: [inspectionPanel(RECORD)] }) };
    render(
      <EachformProvider client={client}>
        <FeatureSlot name="job.details.sidebar" context={{ jobId: 'job_1' }} />
      </EachformProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Save checklist' }));
    expect(textOf(screen.getByRole('alert'))).toContain('This form cannot be submitted here.');
  });
});

describe('action buttons', () => {
  const root = { type: 'stack', children: [{ type: 'text', value: 'Approval' }, buttonNode()] };

  it('send the button id only and show the refreshed panel', async () => {
    const h = harness([panelWith(root)]);
    h.answer(refreshedAnswer(panelWith({ type: 'text', value: 'Approved' })));
    renderSlot(h);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Approved')).toBeTruthy();
    expect(h.submits()).toEqual([
      {
        slot: 'job.details.sidebar',
        slotContext: { jobId: 'job_1' },
        feature: 'installation-compliance',
        panelId: 'inspection-panel',
        buttonId: 'approve',
        idempotencyKey: expect.stringMatching(/^[0-9a-f]{32}$/),
      },
    ]);
  });

  it('ask first when the button has confirm, and do nothing on cancel', async () => {
    const h = harness([
      panelWith({ type: 'stack', children: [buttonNode({ confirm: 'Approve this job?' })] }),
    ]);
    h.answer(problem(422, { detail: 'Already approved.' }));
    renderSlot(h);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await userEvent.click(approve);
    const dialog = screen.getByRole('alertdialog', { name: 'Approve this job?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(approve);
    expect(h.submits()).toHaveLength(0);

    await userEvent.click(approve);
    await userEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Approve' }),
    );
    expect(textOf(await screen.findByRole('alert'))).toContain('Already approved.');
    expect(h.submits()).toHaveLength(1);
  });

  it('send each press once while in flight', async () => {
    const h = harness([panelWith(root)]);
    const answer = deferred();
    h.answer(answer.promise);
    renderSlot(h);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await userEvent.click(approve);
    await userEvent.click(approve);
    expect(attr(approve, 'aria-disabled')).toBe('true');
    expect(h.submits()).toHaveLength(1);
    await act(async () => answer.resolve(refreshedAnswer(panelWith(root))));
    await waitFor(() => expect(attr(approve, 'aria-disabled')).toBeNull());
    expect(textOf(screen.getByRole('status'))).toContain('Done.');
  });
});

describe('isolation and hostile content', () => {
  it('replaces only the panel with an invalid form; the others keep working', async () => {
    const bad = panel({
      panelId: 'bad-panel',
      tree: treeWith(checkboxNode('photos', 'Loose field')),
    });
    const h = harness([bad, inspectionPanel(RECORD)]);
    renderSlot(h);
    expect(await screen.findByRole('checkbox', { name: 'Photos uploaded' })).toBeTruthy();
    expect(screen.getByText(/This section could not be displayed/)).toBeTruthy();
    expect(screen.queryByText('Loose field')).toBeNull();
    // Reported from an effect after the commit, which a loaded machine can run after the DOM
    // query above resolved: wait for it instead of racing it.
    await waitFor(() =>
      expect(h.events).toContainEqual(
        expect.objectContaining({
          kind: 'invalid_panel',
          panelId: 'bad-panel',
          message: expect.stringMatching(/^bad_scope/),
        }),
      ),
    );
  });

  it('renders markup in labels, options, confirm text and server messages as text', async () => {
    const html = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    const root = {
      type: 'stack',
      children: [
        formNode(
          [
            { type: 'checkbox', name: 'a', label: html },
            { type: 'select', name: 'b', label: 'Pick', options: [{ value: html, label: html }] },
          ],
          { submitLabel: html },
        ),
        buttonNode({ label: 'Go', confirm: html }),
        {
          type: 'list',
          items: { bind: 'data.job.lines' },
          item: { type: 'text', value: { bind: 'item.html' } },
        },
      ],
    };
    const h = harness([panelWith(root, { lines: [{ html }] })]);
    h.answer(problem(422, { detail: html, errors: [{ field: 'a', message: html }] }));
    renderSlot(h);
    await userEvent.click(await screen.findByRole('button', { name: 'Go' }));
    await userEvent.click(screen.getByRole('button', { name: html }));
    await screen.findByRole('alert');

    expect(document.querySelector('img, script, [onerror]')).toBeNull();
    expect(screen.getAllByText(html).length).toBeGreaterThanOrEqual(5);
  });
});
