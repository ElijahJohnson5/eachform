/**
 * Applying summary operations (ADR-0036): a summary view's tiles or groups, replaced whole and in
 * order (a rename and a reorder are the same operation, so Studio's direct edits and a model's
 * edits produce the same batch and the same undo). What the numbers may count is the checker's
 * business after the batch (`check-summary-views.ts`).
 */

import type { FeaturePlan, SummaryView } from '@eachform/protocol';

import { isSummaryView } from './access.ts';
import { isFailure, locate } from './apply-pages.ts';
import { failure } from './failures.ts';
import type { OpFailure } from './failures.ts';
import type { SetSummaryGroupsOp, SetSummaryTilesOp } from './types.ts';

type Result = OpFailure | undefined;

/** The summary view an operation addresses, or why it is not one. */
function summaryAt(
  plan: FeaturePlan,
  op: SetSummaryTilesOp | SetSummaryGroupsOp,
): SummaryView | OpFailure {
  const found = locate(plan, op.page, op.view);
  if (isFailure(found)) return found;
  if (!isSummaryView(found.view)) {
    return failure(
      'ops.view.kind',
      `view \`${op.view}\` of page \`${op.page}\` is a ${found.view.kind} view, not a summary`,
      'Change tiles and groups only on a view of kind `summary`; add one with addView.',
    );
  }
  return found.view;
}

export function setSummaryTiles(plan: FeaturePlan, op: SetSummaryTilesOp): Result {
  const view = summaryAt(plan, op);
  if (isFailure(view)) return view;
  if (op.tiles.length === 0) delete view.tiles;
  else view.tiles = structuredClone([...op.tiles]);
  return undefined;
}

export function setSummaryGroups(plan: FeaturePlan, op: SetSummaryGroupsOp): Result {
  const view = summaryAt(plan, op);
  if (isFailure(view)) return view;
  if (op.groups.length === 0) delete view.groups;
  else view.groups = structuredClone([...op.groups]);
  return undefined;
}
