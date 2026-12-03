// Keyboard and screen-reader behaviour of forms and action buttons with the default adapters:
// tab order, Enter and Space, accessible names and descriptions, live-region announcements and
// where focus goes after each outcome. Driven with user-event, like a keyboard user.
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import {
  INSPECTION_SOURCE,
  JOB_REQUEST,
  asRecord,
  buttonNode,
  checkboxNode,
  formNode,
  inspectionPanel,
  panel,
  treeWith,
} from './test-fixtures.ts';
import { deferred, harness, problem, refreshedAnswer, renderSlot } from './test-harness.ts';

afterEach(cleanup);

/** The stored inspection ({@link asRecord} shorthand). */
const RECORD = { version: 3, photos: false, wiring: false };

const focused = (): Element | null => document.activeElement;
const attr = (element: Element | null, name: string): string | null =>
  element?.getAttribute(name) ?? null;
const isChecked = (element: HTMLElement): boolean =>
  element instanceof HTMLInputElement && element.checked;
const describedBy = (element: Element | null): string =>
  (attr(element, 'aria-describedby') ?? '')
    .split(/\s+/)
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ')
    .trim();

/** A form with every field type, then an action button outside it. */
function fullPanel(): Record<string, unknown> {
  return panel({
    tree: treeWith(
      {
        type: 'stack',
        children: [
          formNode(
            [
              { type: 'input', name: 'notes', label: 'Notes', inputType: 'text', maxLength: 200 },
              {
                type: 'input',
                name: 'reading',
                label: 'Meter reading',
                inputType: 'number',
                max: 100,
              },
              {
                type: 'select',
                name: 'outcome',
                label: 'Outcome',
                options: [
                  { value: 'pass', label: 'Pass' },
                  { value: 'fail', label: 'Fail' },
                ],
              },
              checkboxNode('photos', 'Photos uploaded'),
            ],
            { submitLabel: 'Save inspection' },
          ),
          buttonNode({ label: 'Approve job', confirm: 'Approve this job now?' }),
        ],
      },
      { job: JOB_REQUEST, inspection: INSPECTION_SOURCE },
    ),
    data: { job: {}, inspection: asRecord(RECORD) },
  });
}

describe('keyboard', () => {
  it('tabs through the fields in tree order, then submit, then the action button', async () => {
    renderSlot(harness([fullPanel()]));
    await screen.findByRole('textbox', { name: 'Notes' });
    const order = [
      screen.getByRole('textbox', { name: 'Notes' }),
      screen.getByRole('spinbutton', { name: 'Meter reading' }),
      screen.getByRole('combobox', { name: 'Outcome' }),
      screen.getByRole('checkbox', { name: 'Photos uploaded' }),
      screen.getByRole('button', { name: 'Save inspection' }),
      screen.getByRole('button', { name: 'Approve job' }),
    ];
    for (const element of order) {
      // oxlint-disable-next-line no-await-in-loop -- one key press after the other
      await userEvent.tab();
      expect(focused()).toBe(element);
    }
  });

  it('submits with Enter in a text field, once', async () => {
    const h = harness([fullPanel()]);
    h.answer(refreshedAnswer(fullPanel()));
    renderSlot(h);
    const notes = await screen.findByRole('textbox', { name: 'Notes' });
    await userEvent.type(notes, 'All good{Enter}');
    const form = notes.closest('form') ?? document.body;
    await waitFor(() => expect(within(form).getByRole('status').textContent).toBe('Saved.'));
    expect(h.submits()).toHaveLength(1);
    expect(h.submits()[0]).toMatchObject({ values: { notes: 'All good', photos: false } });
  });

  it('toggles a checkbox with Space and submits with Enter on the submit button', async () => {
    const h = harness([inspectionPanel(RECORD)]);
    h.answer(refreshedAnswer(inspectionPanel({ ...RECORD, version: 4, photos: true })));
    renderSlot(h);
    await screen.findByRole('checkbox', { name: 'Photos uploaded' });
    await userEvent.tab();
    await userEvent.keyboard(' ');
    expect(isChecked(screen.getByRole('checkbox', { name: 'Photos uploaded' }))).toBe(true);
    await userEvent.tab();
    await userEvent.tab();
    expect(focused()).toBe(screen.getByRole('button', { name: 'Save checklist' }));
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(h.submits()).toHaveLength(1));
    expect(h.submits()[0]).toMatchObject({ values: { photos: true, wiring: false } });
  });

  it('keeps focus on the submit button while pending and after success', async () => {
    const h = harness([inspectionPanel(RECORD)]);
    const answer = deferred();
    h.answer(answer.promise);
    renderSlot(h);
    const save = await screen.findByRole('button', { name: 'Save checklist' });
    save.focus();
    await userEvent.keyboard('{Enter}');
    expect(focused()).toBe(save);
    expect(attr(save, 'aria-disabled')).toBe('true');
    await act(async () =>
      answer.resolve(refreshedAnswer(inspectionPanel({ ...RECORD, version: 4 }))),
    );
    await waitFor(() => expect(attr(save, 'aria-disabled')).toBeNull());
    expect(focused()).toBe(screen.getByRole('button', { name: 'Save checklist' }));
  });

  it('returns focus to a text field that was disabled while pending', async () => {
    const h = harness([fullPanel()]);
    h.answer(new TypeError('offline'), new TypeError('offline'));
    renderSlot(h);
    const notes = await screen.findByRole('textbox', { name: 'Notes' });
    await userEvent.type(notes, 'x{Enter}');
    await screen.findByRole('alert');
    expect(focused()).toBe(screen.getByRole('textbox', { name: 'Notes' }));
  });

  it('opens the confirmation with Enter, focuses Cancel, and Escape returns to the button', async () => {
    const h = harness([fullPanel()]);
    renderSlot(h);
    const approve = await screen.findByRole('button', { name: 'Approve job' });
    approve.focus();
    await userEvent.keyboard('{Enter}');
    const dialog = screen.getByRole('alertdialog', { name: 'Approve this job now?' });
    expect(focused()).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(focused()).toBe(approve);
    expect(h.submits()).toHaveLength(0);
  });

  it('confirms with Shift+Tab to the action and Enter', async () => {
    const h = harness([fullPanel()]);
    h.answer(refreshedAnswer(fullPanel()));
    renderSlot(h);
    const approve = await screen.findByRole('button', { name: 'Approve job' });
    approve.focus();
    await userEvent.keyboard('{Enter}');
    await userEvent.tab({ shift: true });
    expect(focused()).toBe(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Approve job' }),
    );
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(h.submits()).toHaveLength(1));
    expect(h.submits()[0]).toMatchObject({ buttonId: 'approve' });
    await waitFor(() =>
      expect(focused()).toBe(screen.getByRole('button', { name: 'Approve job' })),
    );
  });
});

describe('screen readers', () => {
  it('names every control by its label and ties the form to its status', async () => {
    renderSlot(harness([fullPanel()]));
    for (const [role, name] of [
      ['textbox', 'Notes'],
      ['spinbutton', 'Meter reading'],
      ['combobox', 'Outcome'],
      ['checkbox', 'Photos uploaded'],
      ['button', 'Save inspection'],
      ['button', 'Approve job'],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- the first lookup waits for the slot
      expect(await screen.findByRole(role, { name })).toBeTruthy();
    }
    // The form is described by its own status region (the button has its own).
    const form = screen.getByRole('textbox', { name: 'Notes' }).closest('form');
    const status = document.getElementById(attr(form, 'aria-describedby') ?? '');
    expect(attr(status, 'role')).toBe('status');
    expect(form?.contains(status)).toBe(true);
    const approve = screen.getByRole('button', { name: 'Approve job' });
    expect(attr(document.getElementById(attr(approve, 'aria-describedby') ?? ''), 'role')).toBe(
      'status',
    );
  });

  it('announces a failed check as an alert, describes the field and focuses it', async () => {
    const h = harness([fullPanel()]);
    renderSlot(h);
    await userEvent.type(await screen.findByRole('spinbutton', { name: 'Meter reading' }), '250');
    await userEvent.click(screen.getByRole('button', { name: 'Save inspection' }));

    expect(screen.getByRole('alert').textContent).toBe('Check the highlighted fields.');
    const reading = screen.getByRole('spinbutton', { name: 'Meter reading' });
    expect(attr(reading, 'aria-invalid')).toBe('true');
    expect(describedBy(reading)).toBe('Enter 100 or less.');
    expect(focused()).toBe(reading);
    // Fields without errors are not marked.
    expect(attr(screen.getByRole('textbox', { name: 'Notes' }), 'aria-invalid')).toBeNull();
    expect(attr(screen.getByRole('textbox', { name: 'Notes' }), 'aria-describedby')).toBeNull();
  });

  it('focuses the first field in tree order among server field errors', async () => {
    const h = harness([fullPanel()]);
    h.answer(
      problem(422, {
        errors: [
          { field: 'photos', message: 'Photos are required.' },
          { field: 'outcome', message: 'Pick an outcome.' },
        ],
      }),
    );
    renderSlot(h);
    await userEvent.click(await screen.findByRole('button', { name: 'Save inspection' }));
    await screen.findByRole('alert');
    const outcome = screen.getByRole('combobox', { name: 'Outcome' });
    expect(focused()).toBe(outcome);
    expect(describedBy(outcome)).toBe('Pick an outcome.');
    expect(describedBy(screen.getByRole('checkbox', { name: 'Photos uploaded' }))).toBe(
      'Photos are required.',
    );
    expect(screen.getByRole('alert').textContent).toBe('Check the highlighted fields.');
  });

  it('announces progress and success politely and conflicts assertively', async () => {
    const h = harness([inspectionPanel(RECORD)]);
    const answer = deferred();
    h.answer(answer.promise, problem(409));
    renderSlot(h);
    await userEvent.click(await screen.findByRole('button', { name: 'Save checklist' }));
    expect(screen.getByRole('status').textContent).toBe('Saving…');
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () =>
      answer.resolve(refreshedAnswer(inspectionPanel({ ...RECORD, version: 4 }))),
    );
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saved.'));

    await userEvent.click(screen.getByRole('button', { name: 'Save checklist' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Someone else changed this record.');
    expect(within(alert).getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('marks the confirmation as an alert dialog labelled by its question', async () => {
    renderSlot(harness([fullPanel()]));
    await userEvent.click(await screen.findByRole('button', { name: 'Approve job' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Approve this job now?' });
    expect(attr(dialog, 'aria-modal')).toBe('false');
    expect(
      within(dialog)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Approve job', 'Cancel']);
  });
});
