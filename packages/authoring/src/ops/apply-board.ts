/**
 * Applying board operations (ADR-0037): `setBoard` sets what a board groups by, how its columns
 * read, the moves its cards may make and how many cards a column shows. Moves and labels are
 * replaced whole, so Studio's direct edits and a model's edits produce the same batch and the same
 * undo. Whether the field is a choice, the moves are between its values and the access class
 * grants `transition` is the checker's business after the batch (`check-board-views.ts`).
 */

import type { BoardView, FeaturePlan } from '@eachform/protocol';

import { asTuple, isBoardView } from './access.ts';
import { isFailure, locate } from './apply-pages.ts';
import { failure } from './failures.ts';
import type { OpFailure } from './failures.ts';
import type { SetBoardOp } from './types.ts';

type Result = OpFailure | undefined;

/** The board view an operation addresses, or why it is not one. */
export function boardAt(
  plan: FeaturePlan,
  op: { readonly page: string; readonly view: string },
): BoardView | OpFailure {
  const found = locate(plan, op.page, op.view);
  if (isFailure(found)) return found;
  if (!isBoardView(found.view)) {
    return failure(
      'ops.view.kind',
      `view \`${op.view}\` of page \`${op.page}\` is a ${found.view.kind} view, not a board`,
      'Change grouping and moves only on a view of kind `board`; add one with addView.',
    );
  }
  return found.view;
}

export function setBoard(plan: FeaturePlan, op: SetBoardOp): Result {
  const view = boardAt(plan, op);
  if (isFailure(view)) return view;
  if (op.groupBy !== undefined) view.groupBy = op.groupBy;
  if (op.options === null) delete view.options;
  else if (op.options !== undefined) view.options = { ...op.options };
  if (op.moves === null || op.moves?.length === 0) delete view.moves;
  else if (op.moves !== undefined) {
    view.moves = asTuple(op.moves.map((move) => ({ from: asTuple([...move.from]), to: move.to })));
  }
  if (op.columnLimit === null) delete view.columnLimit;
  else if (op.columnLimit !== undefined) view.columnLimit = op.columnLimit;
  return undefined;
}
