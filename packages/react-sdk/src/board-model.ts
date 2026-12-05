// What a board (ADR-0037) shows, without React: its cards by column (with moves in flight shown
// where they are going), the columns folded at their limit, and which moves each card may make
// and why not. The host server decides every move again; this only keeps the UI honest about
// what it will accept.

import { LIMITS } from './protocol.ts';
import type { BoardNode, JsonObject, JsonValue, UiNode } from './protocol.ts';

/** Default English texts of boards; host adapters may reuse them. */
export const BOARD_TEXT = {
  moveTo: 'Move to…',
  empty: 'Nothing here',
  untitled: 'Untitled card',
  showMore: (count: number): string => `Show ${String(count)} more`,
  showFewer: 'Show fewer',
  cards: (count: number): string => (count === 1 ? '1 card' : `${String(count)} cards`),
  truncated: (count: number): string => `Only the first ${String(count)} cards are on this board.`,
  readOnly: 'You can see this board, but you can’t move its cards.',
  notAllowed: 'You can’t move cards on this board.',
  notFrom: (from: string, to: string): string => `Cards in ${from} can’t move to ${to}.`,
  here: 'It’s here now.',
  moving: (title: string, to: string): string => `Moving “${title}” to ${to}…`,
  moved: (title: string, to: string): string => `Moved “${title}” to ${to}.`,
  forbidden: (title: string, to: string): string =>
    `You’re not allowed to move “${title}” to ${to}. It’s back where it was.`,
  stale: (title: string): string =>
    `“${title}” changed since the board loaded, so it didn’t move. The board shows where it is now.`,
  gone: (title: string): string => `“${title}” isn’t on this board any more.`,
  network: (title: string, from: string): string =>
    `Couldn’t reach the server, so “${title}” stayed in ${from}. Try again.`,
  failed: (title: string, from: string): string =>
    `“${title}” couldn’t be moved and stayed in ${from}. Try again.`,
  grip: (title: string): string => `Move “${title}”`,
  pickUp: (title: string, column: string): string =>
    `Picked up “${title}” in ${column}. Use the left and right arrow keys to choose a column, then Space to drop it, or Escape to cancel.`,
  over: (column: string): string => `${column}. Press Space to move it here.`,
  overHome: (column: string): string => `${column}, where it is now.`,
  overRefused: (column: string, reason: string): string => `${column}. ${reason}`,
  cancelled: (title: string, column: string): string =>
    `Move cancelled. “${title}” stays in ${column}.`,
  dropHere: (column: string): string => `Drop to move to ${column}`,
  instructions:
    'Press Space or Enter to pick up a card, the arrow keys to choose a column, and Space again to drop it.',
} as const;

/** One record of the board's query, as the board places it. */
export interface BoardRecord {
  readonly id: string;
  readonly version: number;
  /** The record's value of the board's field, if it is a string. */
  readonly value: string | null;
  /** The whole `feature-record`, what `item.*` bindings read. */
  readonly item: JsonObject;
}

/** Whether a card may go to a column, and why not. */
export interface BoardTarget {
  readonly value: string;
  readonly label: string;
  readonly allowed: boolean;
  /** Plain text, set when `allowed` is false. */
  readonly reason?: string;
}

/** The tree's boards, in tree order (boards sit outside forms and list items). */
export function collectBoards(node: UiNode): BoardNode[] {
  if (node.type === 'board') return [node];
  if (node.type === 'stack') return node.children.flatMap(collectBoards);
  if (node.type === 'when') {
    return [node.then, ...(node.else === undefined ? [] : [node.else])].flatMap(collectBoards);
  }
  return [];
}

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The records of a board's (validated) query value, in the order the host listed them. */
export function boardRecords(board: BoardNode, value: JsonValue | undefined): BoardRecord[] {
  const items = isObject(value) && Array.isArray(value['items']) ? value['items'] : [];
  const out: BoardRecord[] = [];
  for (const item of items.slice(0, LIMITS.maxListItems)) {
    if (!isObject(item) || typeof item['id'] !== 'string' || typeof item['version'] !== 'number') {
      continue;
    }
    const body = isObject(item['body']) ? item['body'] : {};
    const field = body[board.field];
    out.push({
      id: item['id'],
      version: item['version'],
      value: typeof field === 'string' ? field : null,
      item,
    });
  }
  return out;
}

/** Whether the query stopped before every record was listed. */
export function boardTruncated(value: JsonValue | undefined): boolean {
  return isObject(value) && value['truncated'] === true;
}

/** Whether the board declares a move from `from` to `to`. */
export function moveDeclared(board: BoardNode, from: string | null, to: string): boolean {
  if (from === null || from === to) return false;
  return (board.moves ?? []).some((move) => move.to === to && move.from.includes(from));
}

function labelOf(board: BoardNode, value: string): string {
  return board.columns.find((column) => column.value === value)?.label ?? value;
}

/**
 * Every other column a card in `from` could go to, in column order: allowed when the board
 * declares that move and the actor may move cards at all; otherwise with the reason.
 */
export function targetsFrom(board: BoardNode, from: string, canMove: boolean): BoardTarget[] {
  return board.columns
    .filter((column) => column.value !== from)
    .map((column): BoardTarget => {
      const { value, label } = column;
      if (!canMove) return { value, label, allowed: false, reason: BOARD_TEXT.notAllowed };
      if (moveDeclared(board, from, value)) return { value, label, allowed: true };
      return {
        value,
        label,
        allowed: false,
        reason: BOARD_TEXT.notFrom(labelOf(board, from), label),
      };
    });
}

/** One column's records, after moves in flight, and how many fold away. */
export interface PlacedColumn {
  readonly value: string;
  readonly label: string;
  /** Every record in the column. */
  readonly records: readonly BoardRecord[];
  /** The records shown (the first `columnLimit`, or all when expanded). */
  readonly shown: readonly BoardRecord[];
  readonly hidden: number;
}

/**
 * The board's columns with their records: a record whose move is in flight (`pending`, record
 * id to column value) shows in the column it is going to. Records whose value is not a column
 * are left out (the plan compiler makes a column of every choice). A `pinned` record (one the
 * user just moved) shows even past the column's limit, so a move never makes its card vanish.
 */
export function placeColumns(
  board: BoardNode,
  records: readonly BoardRecord[],
  pending: ReadonlyMap<string, string>,
  expanded: ReadonlySet<string>,
  pinned: ReadonlySet<string> = new Set(),
): PlacedColumn[] {
  const limit = board.columnLimit ?? LIMITS.defaultColumnLimit;
  return board.columns.map((column) => {
    const inColumn = records.filter(
      (record) => (pending.get(record.id) ?? record.value) === column.value,
    );
    const shown = expanded.has(column.value)
      ? inColumn
      : inColumn.filter((record, index) => index < limit || pinned.has(record.id));
    return {
      value: column.value,
      label: column.label,
      records: inColumn,
      shown,
      hidden: inColumn.length - shown.length,
    };
  });
}

/** The label of a column value, for messages. */
export function columnLabel(board: BoardNode, value: string | null): string {
  return value === null ? '' : labelOf(board, value);
}
