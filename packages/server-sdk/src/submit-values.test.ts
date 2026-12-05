import type { FormNode } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { InvalidValues } from './submit-problems.ts';
import { checkValues } from './submit-values.ts';

const form: FormNode = {
  type: 'form',
  id: 'create',
  submit: { createRecord: { collection: 'tasks' } },
  children: [
    { type: 'dateInput', name: 'dueDate', label: 'Due date' },
    { type: 'dateTimeInput', name: 'startsAt', label: 'Starts' },
    { type: 'moneyInput', name: 'estimate', label: 'Estimate', currency: 'USD', min: 0 },
    { type: 'textArea', name: 'notes', label: 'Notes', maxLength: 10 },
    {
      type: 'referenceSelect',
      name: 'assignee',
      label: 'Assignee',
      entity: 'user',
      options: { items: { bind: 'data.refUser.items' }, value: 'id', label: 'name' },
    },
  ],
};

const data = { refUser: { items: [{ id: 'u1', name: 'Ada' }] } };

function fieldErrors(values: Record<string, unknown>, served: Record<string, unknown> = data) {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON test values
    checkValues(form, values as Parameters<typeof checkValues>[1], served);
  } catch (error) {
    if (error instanceof InvalidValues) return error.errors;
    throw error;
  }
  return [];
}

describe('checkValues for field kinds (ADR-0035)', () => {
  it('accepts fitting values', () => {
    expect(
      fieldErrors({
        dueDate: '2026-12-31',
        startsAt: '2026-12-31T09:00:00.000Z',
        estimate: 150_000,
        notes: 'short',
        assignee: 'u1',
      }),
    ).toEqual([]);
  });

  it('refuses what the renderer refuses, with the same messages', () => {
    expect(
      fieldErrors({
        dueDate: '31/12/2026',
        startsAt: '2026-12-31',
        estimate: 1.5,
        notes: 'much too long',
        assignee: 'u2',
      }),
    ).toEqual([
      { field: 'dueDate', message: 'Enter a date.' },
      { field: 'startsAt', message: 'Enter a date and time.' },
      { field: 'estimate', message: 'Enter an amount.' },
      { field: 'notes', message: 'Use at most 10 characters.' },
      { field: 'assignee', message: 'Choose one of the options.' },
    ]);
  });

  it('checks references against the data this server resolved, failing closed without it', () => {
    expect(fieldErrors({ assignee: 'u1' }, {})).toEqual([
      { field: 'assignee', message: 'Choose one of the options.' },
    ]);
  });
});
