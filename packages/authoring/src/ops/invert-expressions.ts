/**
 * Undo of computed values and conditions (ADR-0037): the previous condition (or none), the
 * removal of an added computed value, and a removed one added back before its old successor with
 * its condition. `invert.ts` verifies each inverse and falls back to `replacePlan` where these do
 * not restore the view exactly (a removed computed value shown as a badge, say).
 */

import type { FeaturePlan } from '@eachform/protocol';

import { entriesOf, pageOf, recordFieldOf, viewOf } from './access.ts';
import type { PlanOp, ViewField } from './types.ts';

type ExpressionOp = Extract<
  PlanOp,
  { op: 'setFieldCondition' | 'addComputedField' | 'removeComputedField' }
>;

function entriesIn(plan: FeaturePlan, page: string, view: string): readonly ViewField[] {
  const found = pageOf(plan, page);
  const located = found === undefined ? undefined : viewOf(found, view);
  return located === undefined ? [] : entriesOf(located.view);
}

/** The candidate inverse of an expression operation applied to `before`. */
export function expressionInverse(op: ExpressionOp, before: FeaturePlan): PlanOp[] {
  const entries = entriesIn(before, op.page, op.view);
  switch (op.op) {
    case 'setFieldCondition': {
      const entry = entries.find((item) =>
        op.field === undefined ? item.label === op.label : recordFieldOf(item) === op.field,
      );
      if (entry === undefined) return [];
      const previous: unknown = Reflect.get(entry, op.rule);
      return [
        {
          ...op,
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read back from the entry it was set on
          condition: previous === undefined ? null : structuredClone(previous as never),
        },
      ];
    }
    case 'addComputedField':
      return [{ op: 'removeComputedField', page: op.page, view: op.view, label: op.label }];
    case 'removeComputedField': {
      const index = entries.findIndex(
        (item) => item.label === op.label && 'value' in item && 'compute' in item.value,
      );
      const entry = entries[index];
      if (entry === undefined || !('value' in entry) || !('compute' in entry.value)) return [];
      const next = entries[index + 1];
      const add: PlanOp = {
        op: 'addComputedField',
        page: op.page,
        view: op.view,
        label: entry.label,
        compute: structuredClone(entry.value.compute),
        ...(next === undefined ? {} : { before: recordFieldOf(next) ?? next.label }),
      };
      if (entry.visibleWhen === undefined) return [add];
      return [
        add,
        {
          op: 'setFieldCondition',
          page: op.page,
          view: op.view,
          label: entry.label,
          rule: 'visibleWhen',
          condition: structuredClone(entry.visibleWhen),
        },
      ];
    }
    default:
      return [];
  }
}
