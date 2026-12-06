// Conditions and computed values in edit mode (ADR-0037): the sentence builder for "Show only
// when…" and "Required when…", the equation builder for "+ Computed value", and the batches they
// send, plus the plain words a saved rule reads as.
import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EditPanel } from './edit-mode.tsx';
import type { Batch } from './edit-ops.ts';
import {
  computationOf,
  conditionOf,
  minorUnits,
  readableFields,
  sentenceOf,
} from './edit-rules-ops.ts';
import type { ConditionField, DraftOutline, OutlineField, OutlineView } from './types.ts';

const control = (name: string, label: string): OutlineField => ({
  key: `field:${name}`,
  label,
  kind: 'control',
  field: name,
  entry: { field: name, label },
});

const STATUS: ConditionField = {
  field: 'status',
  label: 'Status',
  type: 'choice',
  comparators: ['equals', 'notEquals', 'oneOf', 'isSet'],
  computable: false,
  choices: [
    { value: 'open', label: 'Open' },
    { value: 'rejected', label: 'Rejected' },
  ],
};
const REASON: ConditionField = {
  field: 'reason',
  label: 'Reason',
  type: 'text',
  comparators: ['equals', 'notEquals', 'isSet'],
  computable: false,
};
const QUANTITY: ConditionField = {
  field: 'quantity',
  label: 'Quantity',
  type: 'number',
  comparators: ['equals', 'notEquals', 'greaterThan', 'lessThan', 'isSet'],
  computable: true,
};
const UNIT_PRICE: ConditionField = {
  field: 'unitPrice',
  label: 'Unit price',
  type: 'money',
  comparators: ['equals', 'notEquals', 'greaterThan', 'lessThan', 'isSet'],
  computable: true,
  currency: 'USD',
};

const EDIT: OutlineView = {
  id: 'edit',
  kind: 'edit',
  title: 'Edit quote',
  collection: 'quotes',
  fields: [
    control('status', 'Status'),
    control('reason', 'Reason'),
    control('quantity', 'Quantity'),
    control('unitPrice', 'Unit price'),
  ],
  hidden: [],
  canAddField: true,
  requiredAllowed: false,
  conditionFields: [STATUS, REASON, QUANTITY, UNIT_PRICE],
};

const outline = (view: OutlineView = EDIT): DraftOutline => ({
  pages: [{ id: 'quotes', title: 'Quotes', audience: null, navigation: 'Quotes', views: [view] }],
  roles: [],
  fieldTypes: ['boolean', 'enum', 'integer', 'money', 'number', 'string'],
  expressions: ['conditions', 'computed'],
});

function panel(view?: OutlineView) {
  const onEdit = vi.fn<(batch: Batch) => void>();
  render(<EditPanel outline={outline(view)} busy={false} onEdit={onEdit} />);
  return { onEdit, edit: screen.getByTestId('edit-panel') };
}

afterEach(cleanup);

describe('rule sentences', () => {
  it('turns a finished sentence into the plan condition, and back', () => {
    const fields = [STATUS, QUANTITY, UNIT_PRICE];
    const rejected = {
      field: 'status',
      comparison: 'equals',
      value: 'rejected',
      values: [],
    } as const;
    expect(conditionOf(rejected, fields)).toEqual({ field: 'status', equals: 'rejected' });
    expect(sentenceOf({ field: 'status', equals: 'rejected' }, fields)).toEqual(rejected);
    const price = {
      field: 'unitPrice',
      comparison: 'greaterThan',
      value: '12.50',
      values: [],
    } as const;
    expect(conditionOf(price, fields)).toEqual({ field: 'unitPrice', greaterThan: 1250 });
    expect(sentenceOf({ field: 'unitPrice', greaterThan: 1250 }, fields)).toEqual(price);
    expect(conditionOf({ ...price, comparison: 'isEmpty' }, fields)).toEqual({
      field: 'unitPrice',
      isSet: false,
    });
    // Not finished: no value yet, or more decimals than the currency has.
    expect(conditionOf({ ...price, value: '' }, fields)).toBeNull();
    expect(minorUnits('12.505', 'USD')).toBeNull();
    expect(minorUnits('1,200', 'JPY')).toBe(1200);
  });

  it('lets "show only when" in a form read only the fields above it, never itself', () => {
    const reason = EDIT.fields[1];
    if (!reason) throw new Error('no reason');
    expect(readableFields(EDIT, reason, 'visibleWhen').map((field) => field.field)).toEqual([
      'status',
    ]);
    expect(readableFields(EDIT, reason, 'requiredWhen').map((field) => field.field)).toEqual([
      'status',
      'quantity',
      'unitPrice',
    ]);
  });

  it('builds a computation from two picks', () => {
    expect(
      computationOf(
        'multiply',
        { kind: 'field', field: 'quantity' },
        { kind: 'field', field: 'unitPrice' },
      ),
    ).toEqual({ multiply: [{ field: 'quantity' }, { field: 'unitPrice' }] });
    expect(computationOf('daysBetween', { kind: 'created' }, { kind: 'today' })).toEqual({
      daysBetween: [{ record: 'createdAt' }, { today: true }],
    });
    expect(
      computationOf('add', { kind: 'field', field: 'quantity' }, { kind: 'number', text: '' }),
    ).toBeNull();
  });
});

describe('"Rules" on a form field', () => {
  it('writes "Show “Reason” only when Status is Rejected" as one batch', async () => {
    const user = userEvent.setup();
    const { onEdit, edit } = panel();
    await user.click(within(edit).getByRole('button', { name: 'Rules for Reason' }));
    await user.click(within(edit).getByRole('button', { name: 'Show only when…' }));
    const form = within(edit).getByRole('form', { name: 'Show “Reason” only when' });
    expect(within(form).getByRole('combobox', { name: 'Field' })).toHaveProperty('value', 'status');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Value' }), 'rejected');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    expect(onEdit).toHaveBeenCalledWith({
      opsVersion: 1,
      ops: [
        {
          op: 'setFieldCondition',
          page: 'quotes',
          view: 'edit',
          field: 'reason',
          rule: 'visibleWhen',
          condition: { field: 'status', equals: 'rejected' },
        },
      ],
    });
  });

  it('writes "required when" with any field of the form', async () => {
    const user = userEvent.setup();
    const { onEdit, edit } = panel();
    await user.click(within(edit).getByRole('button', { name: 'Rules for Reason' }));
    await user.click(within(edit).getByRole('button', { name: 'Required when…' }));
    const form = within(edit).getByRole('form', { name: '“Reason” is required when' });
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Field' }), 'quantity');
    await user.selectOptions(
      within(form).getByRole('combobox', { name: 'How to compare' }),
      'greaterThan',
    );
    await user.type(within(form).getByRole('textbox', { name: 'Value' }), '10');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    expect(onEdit.mock.calls[0]?.[0]).toMatchObject({
      ops: [{ rule: 'requiredWhen', condition: { field: 'quantity', greaterThan: 10 } }],
    });
  });

  it('says why the first field cannot depend on anything', async () => {
    const user = userEvent.setup();
    const { edit } = panel();
    await user.click(within(edit).getByRole('button', { name: 'Rules for Status' }));
    expect(
      within(edit).getByText(
        '“Status” can only depend on fields above it. Move one above it first.',
      ),
    ).toBeTruthy();
  });

  it('shows a saved rule in words under the field, and removes it', async () => {
    const user = userEvent.setup();
    const reason: OutlineField = {
      ...control('reason', 'Reason'),
      visibleWhen: {
        condition: { field: 'status', equals: 'rejected' },
        text: 'Shows only when Status is Rejected',
      },
    };
    const { onEdit, edit } = panel({ ...EDIT, fields: [control('status', 'Status'), reason] });
    expect(within(edit).getByText('Shows only when Status is Rejected')).toBeTruthy();
    await user.click(within(edit).getByRole('button', { name: 'Rules for Reason' }));
    await user.click(within(edit).getByRole('button', { name: 'Always show Reason' }));
    expect(onEdit.mock.calls[0]?.[0]).toMatchObject({
      ops: [{ op: 'setFieldCondition', field: 'reason', rule: 'visibleWhen', condition: null }],
    });
  });
});

describe('"+ Computed value"', () => {
  it('adds "Total = Quantity × Unit price", reading it back in words first', async () => {
    const user = userEvent.setup();
    const { onEdit, edit } = panel();
    await user.click(
      within(edit).getByRole('button', { name: 'Add a computed value to Edit form: Edit quote' }),
    );
    const form = within(edit).getByRole('form', { name: 'New computed value in Edit quote' });
    await user.type(within(form).getByRole('textbox', { name: 'Name' }), 'Total');
    expect(within(form).getByRole('combobox', { name: 'First value' })).toHaveProperty(
      'value',
      'field:quantity',
    );
    await user.selectOptions(
      within(form).getByRole('combobox', { name: 'Second value' }),
      'field:unitPrice',
    );
    expect(within(form).getByText('“Total” is Quantity × Unit price.')).toBeTruthy();
    await user.click(within(form).getByRole('button', { name: 'Add value' }));
    expect(onEdit).toHaveBeenCalledWith({
      opsVersion: 1,
      ops: [
        {
          op: 'addComputedField',
          page: 'quotes',
          view: 'edit',
          label: 'Total',
          compute: { multiply: [{ field: 'quantity' }, { field: 'unitPrice' }] },
        },
      ],
    });
  });

  it('refuses a name the view already shows', async () => {
    const user = userEvent.setup();
    const { edit } = panel();
    await user.click(within(edit).getByRole('button', { name: /Add a computed value/ }));
    await user.type(within(edit).getByRole('textbox', { name: 'Name' }), 'quantity');
    expect(
      within(edit).getByText('This view already shows “quantity”. Pick another name.'),
    ).toBeTruthy();
    expect(within(edit).getByRole('button', { name: 'Add value' })).toHaveProperty(
      'disabled',
      true,
    );
  });

  it('removes a computed value by its name', async () => {
    const user = userEvent.setup();
    const total: OutlineField = {
      key: 'computed:Total',
      label: 'Total',
      kind: 'computed',
      field: null,
      entry: { label: 'Total', value: { compute: {} } },
      computed: { compute: {}, text: 'Quantity × Unit price' },
    };
    const { onEdit, edit } = panel({ ...EDIT, fields: [...EDIT.fields, total] });
    expect(within(edit).getByText('Quantity × Unit price')).toBeTruthy();
    await user.click(within(edit).getByRole('button', { name: 'Remove Total' }));
    expect(onEdit.mock.calls[0]?.[0]).toEqual({
      opsVersion: 1,
      ops: [{ op: 'removeComputedField', page: 'quotes', view: 'edit', label: 'Total' }],
    });
  });

  it('is not offered when the host does not work out values', () => {
    const onEdit = vi.fn<(batch: Batch) => void>();
    render(<EditPanel outline={{ ...outline(), expressions: [] }} busy={false} onEdit={onEdit} />);
    expect(screen.queryByRole('button', { name: /Add a computed value/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Rules for Reason' })).toBeNull();
  });
});
