/**
 * Applying the action-step operations (ADR-0018 `action` views) to a working copy of a normalized
 * plan. Same contract as `apply-collections.ts`.
 */

import type { CollectionView, FeaturePlan, PlanStep } from '@eachform/protocol';

import { asTuple, isCollectionView } from './access.ts';
import { isFailure, locate } from './apply-pages.ts';
import { choices, exists, failure, missing } from './failures.ts';
import type { OpFailure } from './failures.ts';
import type { AddActionStepOp, BindStepInputOp, RemoveActionStepOp } from './types.ts';

type Result = OpFailure | undefined;

interface Target {
  readonly page: string;
  readonly view: string;
}

/** The action view an operation addresses, or why it is not one. */
function actionView(plan: FeaturePlan, op: Target): CollectionView | OpFailure {
  const found = locate(plan, op.page, op.view);
  if (isFailure(found)) return found;
  const { view } = found;
  if (!isCollectionView(view) || view.kind !== 'action') {
    return failure(
      'ops.view.kind',
      `view \`${op.view}\` of page \`${op.page}\` is not an action form, so it has no steps`,
      'Address a collection view of kind `action`, or add one with addView.',
    );
  }
  return view;
}

function stepIndex(view: CollectionView, op: Target, id: string): number | OpFailure {
  const steps = view.steps ?? [];
  const index = steps.findIndex((step) => step.id === id);
  if (index !== -1) return index;
  return missing(
    'step',
    `the action form \`${op.view}\` of page \`${op.page}\` has no step \`${id}\``,
    `Address one of its steps: ${choices(steps.map((step) => step.id))}.`,
  );
}

export function addActionStep(plan: FeaturePlan, op: AddActionStepOp): Result {
  const view = actionView(plan, op);
  if (isFailure(view)) return view;
  const steps: PlanStep[] = [...(view.steps ?? [])];
  if (steps.some((step) => step.id === op.step.id)) {
    return exists(
      'step',
      `the action form \`${op.view}\` already has a step \`${op.step.id}\``,
      `Choose a step id other than ${choices(steps.map((step) => step.id))}.`,
    );
  }
  let position = steps.length;
  if (op.before !== undefined) {
    const index = stepIndex(view, op, op.before);
    if (typeof index !== 'number') return index;
    position = index;
  }
  steps.splice(position, 0, structuredClone(op.step));
  view.steps = asTuple(steps);
  return undefined;
}

export function bindStepInput(plan: FeaturePlan, op: BindStepInputOp): Result {
  const view = actionView(plan, op);
  if (isFailure(view)) return view;
  const index = stepIndex(view, op, op.step);
  if (typeof index !== 'number') return index;
  const step = view.steps?.[index];
  if (step === undefined || !('input' in step)) {
    return failure(
      'ops.step.kind',
      `step \`${op.step}\` changes a record's state: it has no inputs to bind`,
      'Bind inputs only of a step that runs an action.',
    );
  }
  if (op.binding !== null) {
    step.input[op.input] = structuredClone({ ...op.binding });
    return undefined;
  }
  if (!Object.hasOwn(step.input, op.input)) {
    return missing(
      'input',
      `step \`${op.step}\` does not bind input \`${op.input}\``,
      `Unbind one of ${choices(Object.keys(step.input))}.`,
    );
  }
  delete step.input[op.input];
  return undefined;
}

export function removeActionStep(plan: FeaturePlan, op: RemoveActionStepOp): Result {
  const view = actionView(plan, op);
  if (isFailure(view)) return view;
  const index = stepIndex(view, op, op.step);
  if (typeof index !== 'number') return index;
  const steps = [...(view.steps ?? [])];
  if (steps.length === 1) {
    return failure(
      'ops.step.last',
      `\`${op.step}\` is the only step of the action form \`${op.view}\``,
      'An action form keeps at least one step; remove the view with removeView instead.',
    );
  }
  steps.splice(index, 1);
  view.steps = asTuple(steps);
  return undefined;
}
