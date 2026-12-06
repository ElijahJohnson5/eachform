// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { moveLines } from './edit-board.tsx';
import { ViewFields } from './edit-fields.tsx';
import type { Batch } from './edit-ops.ts';
import type { OutlineBoard, OutlinePage, OutlineView } from './types.ts';

afterEach(cleanup);

const BOARD: OutlineBoard = {
  groupBy: 'status',
  groupable: [
    { field: 'severity', label: 'Severity' },
    { field: 'status', label: 'Status' },
  ],
  columns: [
    { value: 'open', label: 'Open' },
    { value: 'in_progress', label: 'In progress' },
    { value: 'resolved', label: 'Resolved' },
  ],
  options: null,
  moves: [
    { from: ['open'], to: 'in_progress' },
    { from: ['open', 'in_progress'], to: 'resolved' },
  ],
  columnLimit: null,
};

const field = (name: string, label: string) => ({
  key: `field:${name}`,
  label,
  kind: 'display' as const,
  field: name,
  entry: { label, value: { field: name } },
});

const VIEW: OutlineView = {
  id: 'board',
  kind: 'board',
  title: 'Issue board',
  collection: 'issues',
  fields: [field('summary', 'Summary'), field('severity', 'Severity')],
  hidden: [field('category', 'Category')],
  canAddField: true,
  requiredAllowed: false,
  board: BOARD,
};
const PAGE: OutlinePage = {
  id: 'issue-queue',
  title: 'Issue queue',
  audience: null,
  navigation: null,
  views: [VIEW],
};

function renderBoard(view: OutlineView = VIEW) {
  const onEdit = vi.fn<(batch: Batch) => void>();
  const announce = vi.fn<(text: string) => void>();
  render(<ViewFields page={PAGE} view={view} busy={false} onEdit={onEdit} announce={announce} />);
  return { onEdit, announce };
}

const ops = (onEdit: ReturnType<typeof renderBoard>['onEdit']) =>
  onEdit.mock.calls.map(([batch]) => batch['ops']);

describe('a board in edit mode', () => {
  it('names the board, its columns and its moves in words', () => {
    renderBoard();
    expect(screen.getByRole('region', { name: 'Board: Issue board' })).toBeTruthy();
    const columns = screen.getByRole('list', { name: 'Columns' });
    expect(
      within(columns)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Open', 'In progress', 'Resolved']);
    expect(moveLines(BOARD)).toEqual(['Open → In progress', 'Open or In progress → Resolved']);
    expect(screen.getByText('Open or In progress → Resolved')).toBeTruthy();
    expect(screen.getByText('Card fields: the first is the card’s title.')).toBeTruthy();
    expect(
      screen.getByText(/Only people your app allows to change status can move cards/),
    ).toBeTruthy();
  });

  it('regroups by another choice field, which clears moves that named the old columns', async () => {
    const { onEdit } = renderBoard();
    await userEvent.setup().selectOptions(screen.getByLabelText('Columns from'), 'severity');
    expect(ops(onEdit)).toEqual([
      [
        {
          op: 'setBoard',
          page: 'issue-queue',
          view: 'board',
          groupBy: 'severity',
          options: null,
          moves: null,
        },
      ],
    ]);
  });

  it('sets the cards per column and makes the board read only', async () => {
    const { onEdit } = renderBoard();
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('Cards per column'), '10');
    await user.click(screen.getByRole('button', { name: 'Make read only' }));
    expect(ops(onEdit)).toEqual([
      [{ op: 'setBoard', page: 'issue-queue', view: 'board', columnLimit: 10 }],
      [{ op: 'setBoard', page: 'issue-queue', view: 'board', moves: null }],
    ]);
  });

  it('reorders card fields with the keyboard and shows a hidden one', async () => {
    const { onEdit } = renderBoard();
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Move Severity, position 2 of 2' }).focus();
    await user.keyboard(' ');
    await user.keyboard('{ArrowUp}');
    await user.keyboard(' ');
    await user.click(screen.getByRole('button', { name: 'Show Category' }));
    const [reorder, show] = ops(onEdit);
    expect(reorder).toEqual([
      {
        op: 'setViewFields',
        page: 'issue-queue',
        view: 'board',
        fields: [
          { label: 'Severity', value: { field: 'severity' } },
          { label: 'Summary', value: { field: 'summary' } },
        ],
      },
    ]);
    expect(JSON.stringify(show)).toContain('category');
  });

  it('shows a column limit that is not one of the choices as it is', () => {
    renderBoard({ ...VIEW, board: { ...BOARD, columnLimit: 4 } });
    const limit = screen.getByLabelText<HTMLSelectElement>('Cards per column');
    expect(limit.value).toBe('4');
    expect([...limit.options].map((option) => option.value)).toEqual(['3', '4', '6', '10', '20']);
  });

  it('says a board without moves is read only', () => {
    renderBoard({ ...VIEW, board: { ...BOARD, moves: [] } });
    expect(screen.getByText('Read only: cards stay in their column.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Make read only' })).toBeNull();
  });
});
