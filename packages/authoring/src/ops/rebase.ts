/**
 * Rebase (ADR-0029, experience plan §8.4–8.5): re-applies a batch onto a newer saved draft when
 * the draft moved while a turn or an edit was in flight. Operations address stable IDs, so this is
 * the same `applyOps` on the new base. An operation whose element no longer exists (or whose new
 * element now exists) is a conflict, named in product language for the administrator: "Your
 * rename of “Serial” no longer applies: the field was removed". Changes elsewhere in the draft
 * are kept; an operation that sets a whole value (a view's fields, a title) wins over the other
 * window's change to that same value.
 */

import type { FeaturePlan } from '@eachform/protocol';

import { pageOf, viewCollection, viewOf } from './access.ts';
import { applyOps } from './apply.ts';
import { collectionName, fieldLabel, pageName, placeName, quote, words } from './describe.ts';
import { elementOf } from './failures.ts';
import type { Element } from './failures.ts';
import type { ApplyInputs, ApplyResult, PlanOp } from './types.ts';

/** Shown with the changelog of a batch that was rebased. */
export const REBASED_NOTE = 'Applied on top of changes made in another window';

/** One operation of the batch that no longer applies to the newer draft. */
export interface RebaseConflict {
  readonly op: number;
  /** The failure code (`ops.missing.field`, `ops.exists.page`, …). */
  readonly code: string;
  readonly text: string;
}

export interface RebaseResult extends ApplyResult {
  readonly conflicts: readonly RebaseConflict[];
}

export interface RebaseInputs extends ApplyInputs {
  /** The draft the batch was written against, for the names in conflict text (else the new base). */
  readonly authoredOn?: FeaturePlan;
}

/** The change an operation makes, as a noun phrase: `rename of “Serial”`. */
export function changeNoun(op: PlanOp, plan: FeaturePlan): string {
  const field = (collection: string, name: string): string =>
    quote(fieldLabel(plan, collection, name));
  switch (op.op) {
    case 'setFeatureInfo':
      return 'change to the feature details';
    case 'setPermissions':
      return 'change to the requested permissions';
    case 'addCollection':
      return `new record type ${quote(collectionName(plan, op.collection))}`;
    case 'removeCollection':
      return `removal of the record type ${quote(collectionName(plan, op.collection))}`;
    case 'addField':
      return `new field ${quote(op.label)}`;
    case 'removeField':
      return `removal of ${field(op.collection, op.field)}`;
    case 'setFieldLabel':
      return `rename of ${field(op.collection, op.field)}`;
    case 'setFieldRequired':
      return `change to whether ${field(op.collection, op.field)} is required`;
    case 'addEnumValue':
      return `new choice ${quote(op.label ?? words(op.value))} for ${field(op.collection, op.field)}`;
    case 'removeEnumValue':
      return `removal of a choice of ${field(op.collection, op.field)}`;
    case 'setIndexes':
      return `change to how ${collectionName(plan, op.collection)} can be filtered`;
    case 'addPage':
      return `new page ${quote(op.definition.title)}`;
    case 'removePage':
      return `removal of the page ${quote(pageName(plan, op.page))}`;
    case 'setPageTitle':
      return `rename of the page ${quote(pageName(plan, op.page))}`;
    case 'setAudience':
      return `change to who can use ${quote(pageName(plan, op.page))}`;
    case 'setNavigation':
      return `navigation change for ${quote(pageName(plan, op.page))}`;
    case 'addView':
      return `new section on ${pageName(plan, op.page)}`;
    case 'removeView':
      return `removal of a section of ${pageName(plan, op.page)}`;
    case 'setViewFields':
      return `change to the fields on ${placeName(plan, op.page, op.view)}`;
    case 'setViewFilter':
      return `change to what ${placeName(plan, op.page, op.view)} lists`;
    case 'setAfterSave':
      return `change to where ${quote(placeName(plan, op.page, op.view))} goes after saving`;
    case 'addLink':
      return `new link ${quote(op.link.label)}`;
    case 'removeLink':
      return `removal of a link on ${placeName(plan, op.page, op.view)}`;
    case 'addActionStep':
      return `new step on ${quote(placeName(plan, op.page, op.view))}`;
    case 'bindStepInput':
    case 'removeActionStep':
      return `change to a step of ${quote(placeName(plan, op.page, op.view))}`;
    case 'setSummaryTiles':
      return `change to the numbers on ${quote(placeName(plan, op.page, op.view))}`;
    case 'setSummaryGroups':
      return `change to the breakdowns on ${quote(placeName(plan, op.page, op.view))}`;
    case 'setBoard':
      return `change to the board ${quote(placeName(plan, op.page, op.view))}`;
    case 'setFieldCondition':
      return op.rule === 'visibleWhen'
        ? `change to when ${quote(op.label ?? fieldLabel(plan, viewCollectionOf(plan, op.page, op.view), op.field ?? ''))} shows`
        : `change to when ${quote(op.label ?? fieldLabel(plan, viewCollectionOf(plan, op.page, op.view), op.field ?? ''))} is required`;
    case 'addComputedField':
      return `new value ${quote(op.label)}`;
    case 'removeComputedField':
      return `removal of ${quote(op.label)}`;
    case 'replaceRegion':
      return op.definition === null
        ? 'return of a screen to its usual layout'
        : 'change to a screen’s layout';
    case 'arrangeMenu':
      return op.profile === null ? 'return of the menu to its usual order' : 'change to the menu';
    case 'replacePlan':
      return 'rewrite of the draft';
    default:
      return 'change';
  }
}

/** The collection of the record view `view` of page `page` (`''` if there is none). */
function viewCollectionOf(plan: FeaturePlan, page: string, view: string): string {
  const found = pageOf(plan, page);
  const located = found === undefined ? undefined : viewOf(found, view);
  return located === undefined ? '' : (viewCollection(located.view) ?? '');
}

const MISSING: Readonly<Record<Element, string>> = {
  page: 'the page was removed',
  view: 'the section was removed',
  collection: 'the record type was removed',
  field: 'the field was removed',
  choice: 'the choice was removed',
  link: 'the link was removed',
  step: 'the step was removed',
  input: 'the step no longer sends that value',
  region: 'the layout was removed',
  menu: 'the menu arrangement was removed',
};

/** Why an operation no longer applies, for a `missing`/`exists` failure code. */
function reason(code: string): string | undefined {
  const found = elementOf(code);
  if (found === undefined) return undefined;
  return found.kind === 'missing' ? MISSING[found.element] : 'the latest draft already has it';
}

/** The conflict text for operation `op` failing with `code`. */
export function conflictText(op: PlanOp, code: string, plan: FeaturePlan): string | undefined {
  const why = reason(code);
  return why === undefined ? undefined : `Your ${changeNoun(op, plan)} no longer applies: ${why}`;
}

/** Re-applies `ops` onto `newBase`. */
export function rebaseOps(
  newBase: FeaturePlan,
  ops: readonly PlanOp[],
  inputs: RebaseInputs,
): RebaseResult {
  const result = applyOps(newBase, ops, inputs);
  const names = inputs.authoredOn ?? newBase;
  const conflicts: RebaseConflict[] = [];
  for (const problem of result.problems) {
    if (problem.op === null) continue;
    const op = ops[problem.op];
    const text = op === undefined ? undefined : conflictText(op, problem.code, names);
    if (text !== undefined) conflicts.push({ op: problem.op, code: problem.code, text });
  }
  return { ...result, conflicts };
}
