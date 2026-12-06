/**
 * Applying operations one after another, structurally: addressing and the published revision's
 * storage rules only, no checker. `applyOps` adds the checker and the changelog; `invertOps` and
 * the tests use the intermediate states.
 */

import type { FeaturePlan } from '@eachform/protocol';

import { addActionStep, bindStepInput, removeActionStep } from './apply-actions.ts';
import { setBoard } from './apply-board.ts';
import {
  addCollection,
  addEnumValue,
  addField,
  removeCollection,
  removeEnumValue,
  removeField,
  setFeatureInfo,
  setFieldLabel,
  setFieldRequired,
  setIndexes,
  setPermissions,
} from './apply-collections.ts';
import type { ApplyContext } from './apply-collections.ts';
import { addComputedField, removeComputedField, setFieldCondition } from './apply-expressions.ts';
import { arrangeMenu } from './apply-navigation.ts';
import {
  addLink,
  addPage,
  addView,
  removeLink,
  removePage,
  removeView,
  setAudience,
  setNavigation,
  setPageTitle,
  setViewFields,
  setViewFilter,
  setAfterSave,
} from './apply-pages.ts';
import { replaceRegion } from './apply-regions.ts';
import { setSummaryGroups, setSummaryTiles } from './apply-summary.ts';
import type { OpFailure } from './failures.ts';
import { normalizePlan } from './normalize.ts';
import type { PlanOp } from './types.ts';

export type { ApplyContext } from './apply-collections.ts';

/** Mutates `plan` (a private copy) by one operation, or says why it cannot. */
function mutate(plan: FeaturePlan, op: PlanOp, context: ApplyContext): OpFailure | undefined {
  switch (op.op) {
    case 'setFeatureInfo':
      return setFeatureInfo(plan, op);
    case 'setPermissions':
      return setPermissions(plan, op);
    case 'addCollection':
      return addCollection(plan, op);
    case 'removeCollection':
      return removeCollection(plan, op, context);
    case 'addField':
      return addField(plan, op, context);
    case 'removeField':
      return removeField(plan, op, context);
    case 'setFieldLabel':
      return setFieldLabel(plan, op);
    case 'setFieldRequired':
      return setFieldRequired(plan, op, context);
    case 'addEnumValue':
      return addEnumValue(plan, op);
    case 'removeEnumValue':
      return removeEnumValue(plan, op, context);
    case 'setIndexes':
      return setIndexes(plan, op, context);
    case 'addPage':
      return addPage(plan, op);
    case 'removePage':
      return removePage(plan, op);
    case 'setPageTitle':
      return setPageTitle(plan, op);
    case 'setAudience':
      return setAudience(plan, op);
    case 'setNavigation':
      return setNavigation(plan, op);
    case 'addView':
      return addView(plan, op);
    case 'removeView':
      return removeView(plan, op);
    case 'setViewFields':
      return setViewFields(plan, op);
    case 'setViewFilter':
      return setViewFilter(plan, op);
    case 'setAfterSave':
      return setAfterSave(plan, op);
    case 'addLink':
      return addLink(plan, op);
    case 'removeLink':
      return removeLink(plan, op);
    case 'addActionStep':
      return addActionStep(plan, op);
    case 'bindStepInput':
      return bindStepInput(plan, op);
    case 'removeActionStep':
      return removeActionStep(plan, op);
    case 'setSummaryTiles':
      return setSummaryTiles(plan, op);
    case 'setSummaryGroups':
      return setSummaryGroups(plan, op);
    case 'setBoard':
      return setBoard(plan, op);
    case 'replaceRegion':
      return replaceRegion(plan, op);
    case 'arrangeMenu':
      return arrangeMenu(plan, op);
    case 'setFieldCondition':
      return setFieldCondition(plan, op);
    case 'addComputedField':
      return addComputedField(plan, op);
    case 'removeComputedField':
      return removeComputedField(plan, op);
    case 'replacePlan':
      // Handled by applyOne (the plan is replaced, not mutated).
      return undefined;
    default:
      return unreachable(op);
  }
}

function unreachable(op: never): never {
  throw new TypeError(`unknown plan operation ${JSON.stringify(op)}`);
}

/** `plan` after `op` (a new object; `plan` is not changed), or why `op` does not apply. */
export function applyOne(
  plan: FeaturePlan,
  op: PlanOp,
  context: ApplyContext,
): { readonly plan: FeaturePlan } | { readonly failure: OpFailure } {
  if (op.op === 'replacePlan') return { plan: normalizePlan(op.plan) };
  const next = structuredClone(plan);
  const failure = mutate(next, op, context);
  return failure === undefined ? { plan: next } : { failure };
}

export type SequenceResult =
  | {
      readonly ok: true;
      /** `states[0]`: the normalized input; `states[i + 1]`: after operation `i`. */
      readonly states: readonly FeaturePlan[];
    }
  | {
      readonly ok: false;
      readonly index: number;
      readonly failure: OpFailure;
      readonly states: readonly FeaturePlan[];
    };

/** Applies `ops` in order to the normalized `plan`, stopping at the first that does not apply. */
export function applySequence(
  plan: FeaturePlan,
  ops: readonly PlanOp[],
  context: ApplyContext,
): SequenceResult {
  const states: FeaturePlan[] = [normalizePlan(plan)];
  for (const [index, op] of ops.entries()) {
    const current = states.at(-1) ?? states[0];
    if (current === undefined) break;
    const next = applyOne(current, op, context);
    if ('failure' in next) return { ok: false, index, failure: next.failure, states };
    states.push(next.plan);
  }
  return { ok: true, states };
}
