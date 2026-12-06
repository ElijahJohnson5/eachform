/**
 * `applyOps` (ADR-0029): applies a batch of plan operations atomically. Pure: no network, no
 * clock, no randomness; the same inputs give the same result.
 *
 * 1. The plan is normalized (`normalizePlan`) and the operations are applied in order to a copy.
 *    The first operation that does not apply (its target is missing, an added element exists, a
 *    storage change the published revision forbids) rejects the batch.
 * 2. The result is checked: storage compatibility against the published revision (only issues
 *    the batch introduces) and the plan checker (`checkPlan`). Any error rejects the batch.
 * 3. A rejected batch changes nothing and returns its problems, each attributed to the operation
 *    that caused it where that can be told (the last operation that touched the element a
 *    diagnostic points at). An accepted batch returns the new plan and its changelog.
 */

import type { FeaturePlan } from '@eachform/protocol';

import { checkPlan } from '../plan/check.ts';
import type { PlanDiagnostic } from '../plan/check.ts';
import { collectionOf, fieldViewsOver, pageOf, viewIdOf, viewsOf } from './access.ts';
import { changeLines } from './changelog.ts';
import { normalizePlan } from './normalize.ts';
import { applySequence } from './sequence.ts';
import { storageIssues, storageRefusal } from './storage-rules.ts';
import type { StorageIssue } from './storage-rules.ts';
import { MAX_BATCH_OPS } from './types.ts';
import type { ApplyInputs, ApplyResult, ChangeLine, OpProblem, PlanOp } from './types.ts';

/** What part of a plan an operation touches, or a diagnostic is about. */
type Scope =
  | { readonly kind: 'all' }
  | { readonly kind: 'feature' }
  | { readonly kind: 'permissions' }
  | { readonly kind: 'region'; readonly region: string }
  | { readonly kind: 'menu'; readonly menu: string }
  | { readonly kind: 'page'; readonly page: string; readonly view?: string }
  | { readonly kind: 'collection'; readonly collection: string; readonly field?: string };

function pageScope(page: string, view?: string): Scope {
  return view === undefined ? { kind: 'page', page } : { kind: 'page', page, view };
}

function fieldScope(collection: string, field?: string): Scope {
  return field === undefined
    ? { kind: 'collection', collection }
    : { kind: 'collection', collection, field };
}

/** The views over a collection, as scopes. */
function viewScopes(plan: FeaturePlan, collection: string): Scope[] {
  return fieldViewsOver(plan, collection).map(({ pageId, viewId }) => pageScope(pageId, viewId));
}

/** What `op`, applied to `before`, touches. */
function scopesOf(op: PlanOp, before: FeaturePlan): Scope[] {
  switch (op.op) {
    case 'setFeatureInfo':
      return [{ kind: 'feature' }];
    case 'setPermissions':
      return [{ kind: 'permissions' }];
    case 'addCollection':
    case 'removeCollection':
    case 'setIndexes':
      return [fieldScope(op.collection)];
    case 'addField':
    case 'removeField':
    case 'setFieldLabel':
    case 'addEnumValue':
    case 'removeEnumValue':
      return [fieldScope(op.collection, op.field), ...viewScopes(before, op.collection)];
    case 'setFieldRequired':
      return [fieldScope(op.collection, op.field)];
    case 'addPage':
    case 'removePage':
    case 'setPageTitle':
    case 'setAudience':
    case 'setNavigation':
      return [pageScope(op.page)];
    case 'addView':
      return [pageScope(op.page, op.view.id)];
    case 'removeView':
    case 'setViewFields':
    case 'setViewFilter':
    case 'setAfterSave':
    case 'addLink':
    case 'removeLink':
    case 'addActionStep':
    case 'bindStepInput':
    case 'removeActionStep':
    case 'setSummaryTiles':
    case 'setSummaryGroups':
    case 'setBoard':
    case 'setFieldCondition':
    case 'addComputedField':
    case 'removeComputedField':
      return [pageScope(op.page, op.view)];
    case 'replaceRegion':
      return [{ kind: 'region', region: op.region }];
    case 'arrangeMenu':
      return [{ kind: 'menu', menu: op.menu }];
    case 'replacePlan':
      return [{ kind: 'all' }];
    default:
      return [];
  }
}

const unescape = (segment: string): string => segment.replaceAll('~1', '/').replaceAll('~0', '~');

/** What a JSON Pointer into `plan` is about. */
function scopeAt(plan: FeaturePlan, pointer: string): Scope | undefined {
  const [root, key, member, index, sub] = pointer.split('/').slice(1).map(unescape);
  if (root === 'feature') return { kind: 'feature' };
  if (root === 'permissions') return { kind: 'permissions' };
  if (root === 'regions' && key !== undefined) return { kind: 'region', region: key };
  if (root === 'navigation' && key !== undefined) return { kind: 'menu', menu: key };
  if (root === 'pages' && key !== undefined) {
    const page = pageOf(plan, key);
    if (page === undefined || member !== 'views' || index === undefined) return pageScope(key);
    const position = Number(index);
    const view = viewsOf(page)[position];
    return view === undefined ? pageScope(key) : pageScope(key, viewIdOf(page, view, position));
  }
  if (root === 'collections' && key !== undefined) {
    if (member === 'record' && index === 'properties' && sub !== undefined)
      return fieldScope(key, sub);
    if (member === 'record' && index === 'required' && sub !== undefined) {
      const field = collectionOf(plan, key)?.record.required?.[Number(sub)];
      return fieldScope(key, field);
    }
    return fieldScope(key);
  }
  return undefined;
}

/** Whether an operation touching `op` may have caused a problem about `target`. */
function covers(op: Scope, target: Scope): boolean {
  if (op.kind === 'all') return true;
  switch (target.kind) {
    case 'all':
      return false;
    case 'feature':
    case 'permissions':
      return op.kind === target.kind;
    case 'page':
      return (
        op.kind === 'page' &&
        op.page === target.page &&
        (op.view === undefined || op.view === target.view)
      );
    case 'region':
      return op.kind === 'region' && op.region === target.region;
    case 'menu':
      return op.kind === 'menu' && op.menu === target.menu;
    case 'collection':
      return (
        op.kind === 'collection' &&
        op.collection === target.collection &&
        (op.field === undefined || target.field === undefined || op.field === target.field)
      );
    default:
      return false;
  }
}

/** The index of the last operation that may have caused a problem about `target`. */
function culprit(touched: readonly Scope[][], target: Scope | undefined): number | null {
  if (target === undefined) return null;
  for (let index = touched.length - 1; index >= 0; index -= 1) {
    if ((touched[index] ?? []).some((scope) => covers(scope, target))) return index;
  }
  return null;
}

const issueKey = (issue: StorageIssue): string => `${issue.code} ${issue.at}`;

function rejected(plan: FeaturePlan, problems: readonly OpProblem[]): ApplyResult {
  return { ok: false, plan, problems, changelog: [] };
}

/**
 * Applies `ops` to `plan` as one batch. `ops` must be typed operations: parse untrusted input with
 * `parsePlanOps` first.
 *
 * @throws {ProtocolError} when the catalog or contract is not a valid protocol document
 */
export function applyOps(
  plan: FeaturePlan,
  ops: readonly PlanOp[],
  inputs: ApplyInputs,
): ApplyResult {
  const context = { published: inputs.published };
  if (ops.length > MAX_BATCH_OPS) {
    return rejected(normalizePlan(plan), [
      {
        op: null,
        code: 'ops.batch.too_long',
        severity: 'error',
        message: `a batch has at most ${MAX_BATCH_OPS} operations, not ${ops.length}`,
        alternative: 'Split the change into several batches.',
      },
    ]);
  }
  const sequence = applySequence(plan, ops, context);
  const start = sequence.states[0] ?? normalizePlan(plan);
  if (!sequence.ok) {
    return rejected(start, [{ op: sequence.index, severity: 'error', ...sequence.failure }]);
  }
  const { states } = sequence;
  const result = states.at(-1) ?? start;
  const touched = ops.map((op, index) => scopesOf(op, states[index] ?? start));

  const problems: OpProblem[] = [];
  const existing = new Set(storageIssues(inputs.published, start).map(issueKey));
  for (const issue of storageIssues(inputs.published, result)) {
    if (existing.has(issueKey(issue))) continue;
    const [collection = '', field] = issue.at.split('.');
    problems.push({
      op: culprit(touched, fieldScope(collection, field)),
      severity: 'error',
      ...storageRefusal(issue.code, issue.at),
    });
  }
  const check = checkPlan({ plan: result, catalog: inputs.catalog, contract: inputs.contract });
  for (const diagnostic of check.diagnostics) {
    // A missing or unused permission is about the request list first, then where it is used.
    const permission = diagnostic.code.startsWith('plan.permission.')
      ? culprit(touched, { kind: 'permissions' })
      : null;
    const op = permission ?? culprit(touched, scopeAt(result, diagnostic.pointer));
    problems.push(fromDiagnostic(diagnostic, op));
  }
  if (problems.some((problem) => problem.severity === 'error')) return rejected(start, problems);

  const changelog: ChangeLine[] = ops.flatMap((op, index) => {
    const before = states[index] ?? start;
    const after = states[index + 1] ?? result;
    return changeLines(op, before, after, inputs.contract, inputs.catalog, result).map((text) => ({
      op: index,
      text,
    }));
  });
  return { ok: true, plan: result, problems, changelog };
}

function fromDiagnostic(diagnostic: PlanDiagnostic, op: number | null): OpProblem {
  return {
    op,
    code: diagnostic.code,
    severity: diagnostic.severity,
    message: diagnostic.message,
    alternative: diagnostic.alternative,
    pointer: diagnostic.pointer,
  };
}

/** One problem as a line for a model's repair: which operation, what, where and what instead. */
export function opProblemLine(problem: OpProblem, ops?: readonly PlanOp[]): string {
  const kind = problem.op === null ? undefined : ops?.[problem.op]?.op;
  const which =
    problem.op === null ? 'batch' : `op ${problem.op}${kind === undefined ? '' : ` (${kind})`}`;
  const where = problem.pointer === undefined ? '' : ` at ${problem.pointer || '/'}`;
  return `${which}: ${problem.code}${where}: ${problem.message}. Instead: ${problem.alternative}`;
}
