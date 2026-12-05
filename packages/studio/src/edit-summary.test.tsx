// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Batch } from './edit-ops.ts';
import { measureText, SummaryFields } from './edit-summary.tsx';
import type { OutlinePage, OutlineView } from './types.ts';

afterEach(cleanup);

const OPEN = {
  id: 'open',
  label: 'Open jobs',
  op: 'count',
  where: { status: { const: 'open' } },
  link: { label: 'View them', page: 'jobs' },
};
const VALUE = {
  id: 'value',
  label: 'Quoted value',
  op: 'sum',
  field: 'quoteCents',
  format: 'money',
  currency: 'USD',
};
const BY_STATUS = { id: 'bystatus', label: 'Jobs by status', op: 'count', by: 'status' };

const VIEW: OutlineView = {
  id: 'glance',
  kind: 'summary',
  title: 'At a glance',
  collection: 'jobs',
  fields: [],
  hidden: [],
  canAddField: false,
  requiredAllowed: false,
  summary: { tiles: [OPEN, VALUE], groups: [BY_STATUS] },
};
const PAGE: OutlinePage = {
  id: 'jobs-summary',
  title: 'Jobs',
  audience: null,
  navigation: 'Jobs',
  views: [VIEW],
};

function renderEditor() {
  const onEdit = vi.fn<(batch: Batch) => void>();
  const announce = vi.fn<(text: string) => void>();
  render(
    <SummaryFields page={PAGE} view={VIEW} busy={false} onEdit={onEdit} announce={announce} />,
  );
  return { onEdit, announce };
}

describe('a summary in edit mode', () => {
  it('lists tiles and breakdowns with what each counts', () => {
    renderEditor();
    const tiles = screen.getByRole('list', { name: 'Tiles' });
    const rows = within(tiles).getAllByTestId('edit-summary-item');
    expect(rows.map((row) => row.textContent)).toEqual([
      'Open jobsHow many, where status is open',
      'Quoted valueTotal quote cents (USD)',
    ]);
    expect(screen.getByRole('list', { name: 'Breakdowns' }).textContent).toContain(
      'How many by status',
    );
  });

  it('renames a tile in place as one setSummaryTiles batch', async () => {
    const { onEdit } = renderEditor();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /Rename tile “Open jobs”/ }));
    const input = screen.getByRole('textbox');
    await user.clear(input);
    await user.type(input, 'Jobs to do{Enter}');
    expect(onEdit).toHaveBeenCalledWith({
      opsVersion: 1,
      ops: [
        {
          op: 'setSummaryTiles',
          page: 'jobs-summary',
          view: 'glance',
          tiles: [{ ...OPEN, label: 'Jobs to do' }, VALUE],
        },
      ],
    });
  });

  it('reorders tiles with the keyboard and says where they went', async () => {
    const { onEdit, announce } = renderEditor();
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Move Open jobs, position 1 of 2' }).focus();
    await user.keyboard(' ');
    await user.keyboard('{ArrowDown}');
    await user.keyboard(' ');
    expect(announce).toHaveBeenLastCalledWith('Dropped Open jobs at position 2 of 2.');
    expect(onEdit).toHaveBeenCalledWith({
      opsVersion: 1,
      ops: [{ op: 'setSummaryTiles', page: 'jobs-summary', view: 'glance', tiles: [VALUE, OPEN] }],
    });
  });

  it('renames a breakdown as one setSummaryGroups batch', async () => {
    const { onEdit } = renderEditor();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /Rename breakdown “Jobs by status”/ }));
    const input = screen.getByRole('textbox');
    await user.clear(input);
    await user.type(input, 'By status{Enter}');
    expect(onEdit).toHaveBeenCalledWith({
      opsVersion: 1,
      ops: [
        {
          op: 'setSummaryGroups',
          page: 'jobs-summary',
          view: 'glance',
          groups: [{ ...BY_STATUS, label: 'By status' }],
        },
      ],
    });
  });

  it('describes sums, money and filters in plain words', () => {
    expect(measureText(VALUE, 'tiles')).toBe('Total quote cents (USD)');
    expect(measureText(BY_STATUS, 'groups')).toBe('How many by status');
  });
});
