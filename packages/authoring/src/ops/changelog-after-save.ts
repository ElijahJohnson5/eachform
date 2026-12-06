/**
 * Changelog lines of where a form goes after saving (ADR-0039): "After saving, “Check out
 * equipment” returns to Equipment and says “Checked out {equipment}”", "… stays on the form",
 * "… returns to the page it was opened from".
 */

import type { FeaturePlan } from '@eachform/protocol';

import { pageName, placeName, quote } from './describe.ts';
import type { SetAfterSaveOp } from './types.ts';

export function afterSaveLines(after: FeaturePlan, op: SetAfterSaveOp): string[] {
  const place = quote(placeName(after, op.page, op.view));
  if (op.afterSave === false) return [`After saving, ${place} stays on the form`];
  const target =
    op.afterSave?.page === undefined
      ? 'the page it was opened from'
      : pageName(after, op.afterSave.page);
  const says =
    op.afterSave?.message === undefined ? '' : ` and says ${quote(op.afterSave.message)}`;
  return [`After saving, ${place} returns to ${target}${says}`];
}
