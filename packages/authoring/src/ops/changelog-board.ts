/**
 * Changelog lines of boards (ADR-0038): "Added a board to Issues, grouped by status", one line per
 * move a card may make ("Cards on “Issue board” can move from “Open” to “In progress”"), and for
 * `setBoard` what changed: the grouping, the column labels, each move added or taken away, and how
 * many cards a column shows. Moves are compared edge by edge (a from-to pair), so regrouping the
 * same edges reads as no change to what people can do.
 */

import { canonicalize } from '@eachform/protocol';
import type { BoardMove, BoardView, FeaturePlan } from '@eachform/protocol';

import { isBoardView, pageOf, viewOf } from './access.ts';
import { choiceLabel, fieldLabel, list, pageName, placeName, quote } from './describe.ts';
import type { SetBoardOp } from './types.ts';

/** `Status` → `status` (an acronym such as `SLA` stays). */
function lower(text: string): string {
  const [first = '', second = ''] = text;
  return second === second.toUpperCase() && second !== second.toLowerCase()
    ? text
    : `${first.toLowerCase()}${text.slice(1)}`;
}

function boardIn(plan: FeaturePlan, page: string, view: string): BoardView | undefined {
  const found = pageOf(plan, page);
  const located = found === undefined ? undefined : viewOf(found, view)?.view;
  return located !== undefined && isBoardView(located) ? located : undefined;
}

/** How a column of `view` reads: the board's label, else the field's choice label. */
function columnName(plan: FeaturePlan, view: BoardView, value: string): string {
  return quote(view.options?.[value] ?? choiceLabel(plan, view.collection, view.groupBy, value));
}

/** The from-to edges of `moves`, as `from\u0000to` keys in move order. */
function edges(moves: readonly BoardMove[] | undefined): string[] {
  return (moves ?? []).flatMap((move) => move.from.map((from) => `${from}\u0000${move.to}`));
}

/** One line per target column: "Cards on X can move from A or B to C". */
function moveLines(
  plan: FeaturePlan,
  view: BoardView,
  place: string,
  keys: readonly string[],
  verb: string,
): string[] {
  const byTarget = new Map<string, string[]>();
  for (const key of keys) {
    const [from = '', to = ''] = key.split('\u0000');
    byTarget.set(to, [...(byTarget.get(to) ?? []), from]);
  }
  return [...byTarget].map(
    ([to, from]) =>
      `Cards on ${place} ${verb} from ${list(
        from.map((value) => columnName(plan, view, value)),
        'or',
      )} to ${columnName(plan, view, to)}`,
  );
}

/** The lines of `addView` with a board. */
export function boardAddedLines(plan: FeaturePlan, page: string, view: BoardView): string[] {
  const what = view.title === undefined ? 'a board' : `the board ${quote(view.title)}`;
  const by = lower(fieldLabel(plan, view.collection, view.groupBy));
  const place = quote(view.title ?? pageName(plan, page));
  return [
    `Added ${what} to ${pageName(plan, page)}, grouped by ${by}`,
    ...moveLines(plan, view, place, edges(view.moves), 'can move'),
  ];
}

/** Lines of `setBoard`. */
export function boardLines(before: FeaturePlan, after: FeaturePlan, op: SetBoardOp): string[] {
  const old = boardIn(before, op.page, op.view);
  const now = boardIn(after, op.page, op.view);
  if (old === undefined || now === undefined) return [];
  const place = quote(placeName(after, op.page, op.view));
  const lines: string[] = [];
  if (op.groupBy !== undefined && op.groupBy !== old.groupBy) {
    lines.push(
      `${place} is now grouped by ${lower(fieldLabel(after, now.collection, now.groupBy))}`,
    );
  }
  if (
    op.options !== undefined &&
    canonicalize(old.options ?? {}) !== canonicalize(op.options ?? {})
  ) {
    lines.push(
      op.options === null
        ? `The columns on ${place} now read as the field’s choices`
        : `Renamed the columns on ${place}`,
    );
  }
  if (op.moves !== undefined) {
    const was = edges(old.moves);
    const next = edges(now.moves);
    if (next.length === 0 && was.length > 0) {
      lines.push(`Made ${place} read only: cards no longer move`);
    } else {
      lines.push(
        ...moveLines(
          after,
          now,
          place,
          next.filter((key) => !was.includes(key)),
          'can now move',
        ),
        ...moveLines(
          before,
          old,
          place,
          was.filter((key) => !next.includes(key)),
          'no longer move',
        ),
      );
    }
  }
  if (op.columnLimit !== undefined && op.columnLimit !== (old.columnLimit ?? null)) {
    const limit = now.columnLimit ?? 6;
    lines.push(`${place} now shows ${limit} ${limit === 1 ? 'card' : 'cards'} per column at first`);
  }
  return lines.length > 0 ? lines : [`Kept ${place} as it was`];
}
