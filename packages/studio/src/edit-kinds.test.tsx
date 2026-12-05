import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { choiceValue, choicesFrom, fieldTypeOptions, schemaFor } from './edit-kinds.ts';
import { EditPanel } from './edit-mode.tsx';
import type { Batch } from './edit-ops.ts';
import type { DraftOutline, OutlineField } from './types.ts';

const field = (name: string, label: string, form = false): OutlineField => ({
  key: `field:${name}`,
  label,
  kind: form ? 'control' : 'display',
  field: name,
  entry: form ? { field: name, label } : { label, value: { field: name } },
});

const OUTLINE: DraftOutline = {
  pages: [
    {
      id: 'tasks',
      title: 'Tasks',
      audience: null,
      navigation: 'Tasks',
      views: [
        {
          id: 'items',
          kind: 'list',
          title: null,
          collection: 'tasks',
          fields: [
            field('title', 'Title'),
            field('due', 'Due date'),
            {
              ...field('priority', 'Priority'),
              choices: [
                { value: 'low', label: 'Low' },
                { value: 'high', label: 'High' },
              ],
            },
          ],
          hidden: [],
          canAddField: true,
          requiredAllowed: false,
          order: {
            where: { jobId: { context: 'jobId' } },
            sort: null,
            fields: [
              { field: 'title', label: 'Title', asc: 'A to Z', desc: 'Z to A' },
              { field: 'due', label: 'Due date', asc: 'earliest first', desc: 'latest first' },
            ],
          },
        },
        {
          id: 'add',
          kind: 'create',
          title: 'Add a task',
          collection: 'tasks',
          fields: [field('title', 'Title', true)],
          hidden: [],
          canAddField: true,
          requiredAllowed: false,
        },
      ],
    },
  ],
  roles: [],
  fieldTypes: ['boolean', 'date', 'dateTime', 'enum', 'integer', 'longText', 'money', 'number'],
  references: [
    { entity: 'job', label: 'Job' },
    { entity: 'user', label: 'Person' },
  ],
};

function panel(onEdit = vi.fn<(batch: Batch) => void>()) {
  render(<EditPanel outline={OUTLINE} busy={false} onEdit={onEdit} />);
  return { onEdit, edit: screen.getByTestId('edit-panel') };
}

afterEach(cleanup);

describe('"+ Field" field kinds', () => {
  it('offers only what the host supports, in plain words', () => {
    expect(fieldTypeOptions(OUTLINE).map((option) => option.label)).toEqual([
      'Short text',
      'Long text',
      'Number',
      'Whole number',
      'Amount of money',
      'Yes or no',
      'Choice from a list',
      'Date',
      'Date and time',
    ]);
    const references = fieldTypeOptions({ ...OUTLINE, fieldTypes: ['reference'] });
    expect(references.map((option) => option.label).slice(-2)).toEqual(['Job', 'Person']);
    // An older relay names no kinds: the plain types and choices only.
    expect(fieldTypeOptions({}).map((option) => option.value)).toEqual([
      'text',
      'longText',
      'number',
      'wholeNumber',
      'yesNo',
      'choice',
    ]);
  });

  it('builds the record schema of each kind', () => {
    expect(schemaFor({ label: 'Due', type: 'date', required: false }, OUTLINE)).toEqual({
      type: 'string',
      kind: 'date',
    });
    expect(
      schemaFor({ label: 'Estimate', type: 'money', required: false, currency: 'EUR' }, OUTLINE),
    ).toEqual({ type: 'integer', kind: 'money', currency: 'EUR', minimum: 0 });
    expect(schemaFor({ label: 'Who', type: 'reference:user', required: false }, OUTLINE)).toEqual({
      type: 'string',
      kind: 'reference',
      entity: 'user',
    });
    expect(schemaFor({ label: 'Notes', type: 'longText', required: false }, {})).toEqual({
      type: 'string',
      maxLength: 2000,
    });
    expect(schemaFor({ label: 'P', type: 'choice', required: false, choices: [] }, OUTLINE)).toBe(
      null,
    );
    expect(choicesFrom('Low\nNormal, High\n\nlow')).toEqual(['Low', 'Normal', 'High']);
    expect(choiceValue('Awaiting parts!')).toBe('awaiting_parts');
  });

  it('adds an amount with its currency, from labelled controls', async () => {
    const { onEdit, edit } = panel();
    const list = within(edit).getByRole('region', { name: 'List' });
    await userEvent.click(within(list).getByRole('button', { name: /Add a field/ }));
    await userEvent.type(within(list).getByLabelText('Name'), 'Estimate');
    await userEvent.selectOptions(within(list).getByLabelText('Type'), 'Amount of money');
    await userEvent.selectOptions(within(list).getByLabelText('Currency'), 'EUR');
    await userEvent.click(within(list).getByRole('button', { name: 'Add field' }));
    expect(onEdit).toHaveBeenCalledWith({
      opsVersion: 1,
      ops: [
        {
          op: 'addField',
          collection: 'tasks',
          field: 'estimate',
          label: 'Estimate',
          schema: { type: 'integer', kind: 'money', currency: 'EUR', minimum: 0 },
          showIn: [{ page: 'tasks', view: 'items' }],
        },
      ],
    });
  });

  it('adds a choice field on a form with its choices as written', async () => {
    const { onEdit, edit } = panel();
    const form = within(edit).getByRole('region', { name: 'New-record form: Add a task' });
    await userEvent.click(within(form).getByRole('button', { name: /Add a field/ }));
    await userEvent.type(within(form).getByLabelText('Name'), 'Priority');
    await userEvent.selectOptions(within(form).getByLabelText('Type'), 'Choice from a list');
    const add = within(form).getByRole('button', { name: 'Add field' });
    // No choices yet: nothing to add.
    expect(add).toHaveProperty('disabled', true);
    const choices = within(form).getByLabelText('Choices');
    expect(choices.getAttribute('aria-describedby')).not.toBe(null);
    await userEvent.type(choices, 'Low{Enter}Normal{Enter}High');
    await userEvent.click(add);
    expect(onEdit).toHaveBeenCalledWith({
      opsVersion: 1,
      ops: [
        {
          op: 'addField',
          collection: 'tasks',
          field: 'priority',
          label: 'Priority',
          schema: { type: 'string', enum: ['low', 'normal', 'high'] },
        },
        {
          op: 'setViewFields',
          page: 'tasks',
          view: 'add',
          fields: [
            { field: 'title', label: 'Title' },
            {
              field: 'priority',
              label: 'Priority',
              options: { low: 'Low', normal: 'Normal', high: 'High' },
            },
          ],
        },
      ],
    });
  });

  it('adds a choice field to a list reading as its choices were written', async () => {
    const { onEdit, edit } = panel();
    const list = within(edit).getByRole('region', { name: 'List' });
    await userEvent.click(within(list).getByRole('button', { name: /Add a field/ }));
    await userEvent.type(within(list).getByLabelText('Name'), 'Stage');
    await userEvent.selectOptions(within(list).getByLabelText('Type'), 'Choice from a list');
    await userEvent.type(within(list).getByLabelText('Choices'), 'To do, In review');
    await userEvent.click(within(list).getByRole('button', { name: 'Add field' }));
    expect(onEdit.mock.calls[0]?.[0]).toMatchObject({
      ops: [
        { op: 'addField' },
        {
          op: 'setViewFields',
          view: 'items',
          fields: expect.arrayContaining([
            {
              label: 'Stage',
              value: { field: 'stage' },
              options: { to_do: 'To do', in_review: 'In review' },
            },
          ]),
        },
      ],
    });
  });

  it('sorts a list from a labelled control, keeping its filter', async () => {
    const { onEdit, edit } = panel();
    const order = within(edit).getByLabelText('Order');
    expect(
      within(order)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual([
      'When added',
      'Title, A to Z',
      'Title, Z to A',
      'Due date, earliest first',
      'Due date, latest first',
    ]);
    await userEvent.selectOptions(order, 'Due date, latest first');
    expect(onEdit).toHaveBeenCalledWith({
      opsVersion: 1,
      ops: [
        {
          op: 'setViewFilter',
          page: 'tasks',
          view: 'items',
          where: { jobId: { context: 'jobId' } },
          sort: { field: 'due', direction: 'desc' },
        },
      ],
    });
  });

  it('adds a choice to a choice field, and refuses one it already has', async () => {
    const { onEdit, edit } = panel();
    const list = within(edit).getByRole('region', { name: 'List' });
    const open = within(list).getByRole('button', { name: 'Add a choice to Priority' });
    await userEvent.click(open);
    expect(open.getAttribute('aria-expanded')).toBe('true');
    const form = within(list).getByRole('form', { name: 'New choice for Priority' });
    const box = within(form).getByLabelText('New choice');
    within(form).getByText('Added after “Low”, “High”.');
    await userEvent.type(box, 'high');
    within(form).getByText('“Priority” already has this choice.');
    expect(box.getAttribute('aria-invalid')).toBe('true');
    expect(within(form).getByRole('button', { name: 'Add choice' })).toHaveProperty(
      'disabled',
      true,
    );
    await userEvent.clear(box);
    await userEvent.type(box, 'Urgent{Enter}');
    expect(onEdit).toHaveBeenCalledWith({
      opsVersion: 1,
      ops: [
        {
          op: 'addEnumValue',
          collection: 'tasks',
          field: 'priority',
          value: 'urgent',
          label: 'Urgent',
        },
      ],
    });
  });
});
