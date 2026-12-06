'use client';

// A board in edit mode (ADR-0038): the choice field its columns come from, each column renamed in
// place, how many cards a column shows at first, and the moves it allows, in words. The card's
// fields are the view's fields below it (the first is the card's title), reordered, hidden and
// shown like any view's. Each gesture is one operation batch; which moves are allowed is asked of
// Studio, because a move is a status change people are allowed to make.

import { useId } from 'react';
import type { ReactNode } from 'react';

import { InlineName } from './edit-inline.tsx';
import { boardColumnLimit, boardGroup, boardReadOnly, renameBoardColumn } from './edit-ops.ts';
import type { Batch } from './edit-ops.ts';
import type { OutlineBoard, OutlinePage, OutlineView } from './types.ts';

const LIMITS = [3, 6, 10, 20] as const;
const DEFAULT_LIMIT = 6;

/** "Open or Triage → In progress", one line per column a card can move to. */
export function moveLines(board: OutlineBoard): string[] {
  const label = (value: string): string =>
    board.columns.find((column) => column.value === value)?.label ?? value;
  return board.moves.map((move) => `${move.from.map(label).join(' or ')} → ${label(move.to)}`);
}

export function BoardSettings({
  page,
  view,
  busy,
  onEdit,
}: {
  readonly page: OutlinePage;
  readonly view: OutlineView;
  readonly busy: boolean;
  readonly onEdit: (batch: Batch) => void;
}): ReactNode {
  const id = useId();
  const board = view.board;
  if (!board) return null;
  const moves = moveLines(board);
  const limit = board.columnLimit ?? DEFAULT_LIMIT;
  // A limit Studio wrote that is not one of the choices stays shown as it is.
  const limits = [...new Set([...LIMITS, limit])].toSorted((a, b) => a - b);
  const grouped =
    board.groupable.find((field) => field.field === board.groupBy)?.label ?? board.groupBy;
  return (
    <div className="ef-edit-board" data-testid="edit-board">
      <div className="ef-edit-board__row">
        <label className="ef-edit-board__label" htmlFor={`${id}-group`}>
          Columns from
        </label>
        <select
          id={`${id}-group`}
          className="ef-input ef-edit-board__select"
          value={board.groupBy}
          aria-describedby={moves.length > 0 ? `${id}-group-note` : undefined}
          aria-disabled={busy || undefined}
          onChange={(event) => {
            if (!busy && event.target.value !== board.groupBy) {
              onEdit(boardGroup(page, view, event.target.value));
            }
          }}
        >
          {board.groupable.map((field) => (
            <option key={field.field} value={field.field}>
              {field.label}
            </option>
          ))}
        </select>
      </div>
      {moves.length > 0 ? (
        <p id={`${id}-group-note`} className="ef-edit-board__note">
          Changing it makes the board read only until you ask for moves again.
        </p>
      ) : null}
      <ol className="ef-edit-board__columns" aria-label="Columns">
        {board.columns.map((column) => (
          <li key={column.value} className="ef-edit-board__column">
            <InlineName
              value={column.label}
              what={`column “${column.label}”`}
              disabled={busy}
              onRename={(label) => onEdit(renameBoardColumn(page, view, column.value, label))}
            />
          </li>
        ))}
      </ol>
      <div className="ef-edit-board__row">
        <label className="ef-edit-board__label" htmlFor={`${id}-limit`}>
          Cards per column
        </label>
        <select
          id={`${id}-limit`}
          className="ef-input ef-edit-board__select ef-edit-board__select--short"
          value={String(limit)}
          aria-disabled={busy || undefined}
          onChange={(event) => {
            const next = Number(event.target.value);
            if (!busy && next !== limit) {
              onEdit(boardColumnLimit(page, view, next === DEFAULT_LIMIT ? null : next));
            }
          }}
        >
          {limits.map((value) => (
            <option key={value} value={String(value)}>
              {value === DEFAULT_LIMIT ? `${value} (default)` : value}, then “Show more”
            </option>
          ))}
        </select>
      </div>
      <div className="ef-edit-board__moves">
        <p className="ef-edit-board__label">Moves</p>
        {moves.length === 0 ? (
          <p className="ef-edit-board__note">Read only: cards stay in their column.</p>
        ) : (
          <>
            <ul className="ef-edit-board__move-list">
              {moves.map((line) => (
                <li key={line} dir="auto">
                  {line}
                </li>
              ))}
            </ul>
            <button
              type="button"
              className="ef-link-button"
              aria-disabled={busy || undefined}
              onClick={() => {
                if (!busy) onEdit(boardReadOnly(page, view));
              }}
            >
              Make read only
            </button>
          </>
        )}
        <p className="ef-edit-board__note">
          Only people your app allows to change {grouped.toLowerCase()} can move cards. To allow
          other moves, ask Studio (for example “let resolved issues go back to open”).
        </p>
      </div>
    </div>
  );
}
