/**
 * Changelog lines of computed values and conditions (ADR-0037), with the labels the
 * administrator sees: "“Reason” now shows only when Status is Rejected", "“Reason” is now
 * required when Status is Rejected", "“Reason” always shows again", "Added “Total” to Add a
 * quote: Quantity × Unit price", "Added “Days open” to Quotes: it counts the days since the record
 * was created".
 */

import type { FeaturePlan } from '@eachform/protocol';

import { pageOf, recordFieldOf, viewOf } from './access.ts';
import { computationWords, conditionWords } from './describe-expressions.ts';
import type { ExpressionPlace } from './describe-expressions.ts';
import { placeName, quote } from './describe.ts';
import type { PlanOp } from './types.ts';

type ExpressionOp = Extract<
  PlanOp,
  { op: 'setFieldCondition' | 'addComputedField' | 'removeComputedField' }
>;

function placeOf(plan: FeaturePlan, page: string, view: string): ExpressionPlace | undefined {
  const found = pageOf(plan, page);
  const located = found === undefined ? undefined : viewOf(found, view);
  return located === undefined ? undefined : { plan, view: located.view };
}

/** Lines for one expression operation applied to `before`, giving `after`. */
export function expressionLines(
  op: ExpressionOp,
  before: FeaturePlan,
  after: FeaturePlan,
): string[] {
  const place = placeOf(after, op.page, op.view);
  if (place === undefined) return [];
  switch (op.op) {
    case 'setFieldCondition': {
      const entry =
        'fields' in place.view
          ? place.view.fields.find((item) =>
              op.field === undefined ? item.label === op.label : recordFieldOf(item) === op.field,
            )
          : undefined;
      const label = quote(entry?.label ?? op.label ?? op.field ?? '');
      if (op.condition === null) {
        return op.rule === 'visibleWhen'
          ? [`${label} always shows again`]
          : [`${label} is no longer required`];
      }
      const when = conditionWords(place, op.condition);
      return op.rule === 'visibleWhen'
        ? [`${label} now shows only when ${when}`]
        : [`${label} is now required when ${when}`];
    }
    case 'addComputedField': {
      // Where it was added: the same value can be added to a form and to a list.
      const added = `Added ${quote(op.label)} to ${placeName(after, op.page, op.view)}`;
      const words = computationWords(place, op.compute);
      return 'daysBetween' in op.compute
        ? [`${added}: it counts ${words}`]
        : [`${added}: ${words}`];
    }
    case 'removeComputedField':
      return [`Removed ${quote(op.label)} from ${placeName(before, op.page, op.view)}`];
    default:
      return [];
  }
}
