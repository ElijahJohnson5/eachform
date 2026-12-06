/**
 * Undo (ADR-0029): the inverse of an applied batch, as another batch. Applying `ops` to a plan and
 * then `invertOps(plan, ops)` to the result gives the (normalized) plan back exactly, in canonical
 * JSON. Undo posts the inverse as a new saved turn; history is never edited.
 *
 * Each operation is inverted against the state it was applied to, by the operation that removes
 * what it added, adds back what it removed (before the same sibling) or sets the previous value.
 * Removals that also emptied view entries (`removeField`, `removeEnumValue`, `removePage`) restore
 * them with `setViewFields` and `addLink`. Every inverse is verified by applying it; where it would
 * not restore the state exactly, that operation inverts to `replacePlan` of the state before it.
 * `replacePlan` always inverts to `replacePlan(before)`.
 */

import { canonicalize } from '@eachform/protocol';
import type { FeaturePlan, PlanLink } from '@eachform/protocol';

import {
  allViews,
  collectionOf,
  entriesOf,
  fieldSchemaOf,
  isBoardView,
  isSummaryView,
  linksOf,
  pageOf,
  recordFieldOf,
  viewOf,
  viewsOf,
  viewsOver,
} from './access.ts';
import { fieldLabel } from './describe.ts';
import { expressionInverse } from './invert-expressions.ts';
import { applyOne, applySequence } from './sequence.ts';
import type { ApplyContext } from './sequence.ts';
import type { PlanOp } from './types.ts';

/** Inversion replays structurally: storage rules decided when the batch was applied. */
const REPLAY: ApplyContext = { published: null };

const same = (a: unknown, b: unknown): boolean => canonicalize(a) === canonicalize(b);

/** `setViewFields` for every view of `target` whose fields differ in `current`. */
function restoreViewFields(target: FeaturePlan, current: FeaturePlan): PlanOp[] {
  const ops: PlanOp[] = [];
  for (const { pageId, viewId, view } of allViews(current)) {
    const page = pageOf(target, pageId);
    const wanted = page === undefined ? undefined : viewOf(page, viewId)?.view;
    if (wanted === undefined || isSummaryView(wanted) || isSummaryView(view)) continue;
    if (!same(wanted.fields, view.fields)) {
      ops.push({
        op: 'setViewFields',
        page: pageId,
        view: viewId,
        fields: structuredClone(wanted.fields),
      });
    }
  }
  return ops;
}

/** `addLink`s putting back the links to `removed` that `before` had, each before its old successor. */
function restoreLinks(before: FeaturePlan, removed: string): PlanOp[] {
  const ops: PlanOp[] = [];
  for (const { pageId, viewId, view } of allViews(before)) {
    if (pageId === removed) continue;
    if (isSummaryView(view)) {
      // Tile links to the page went with it: the tiles as they were.
      if ((view.tiles ?? []).some((tile) => tile.link?.page === removed)) {
        ops.push({
          op: 'setSummaryTiles',
          page: pageId,
          view: viewId,
          tiles: structuredClone(view.tiles ?? []),
        });
      }
      continue;
    }
    const links: readonly PlanLink[] = view.links ?? [];
    for (let index = links.length - 1; index >= 0; index -= 1) {
      const link = links[index];
      if (link === undefined || link.page !== removed) continue;
      const next = links[index + 1]?.page;
      ops.push({
        op: 'addLink',
        page: pageId,
        view: viewId,
        link: structuredClone(link),
        ...(next === undefined ? {} : { before: next }),
      });
    }
  }
  return ops;
}

/** The candidate inverse of `op`, which turned `before` into `after`. */
function candidate(op: PlanOp, before: FeaturePlan, after: FeaturePlan): PlanOp[] {
  switch (op.op) {
    case 'setFeatureInfo':
      return [
        {
          op: 'setFeatureInfo',
          ...(op.description === undefined
            ? {}
            : { description: before.feature.description ?? null }),
          ...(op.version === undefined ? {} : { version: before.feature.version }),
        },
      ];
    case 'setPermissions':
      return [{ op: 'setPermissions', permissions: [...before.permissions] }];
    case 'addCollection':
      return [{ op: 'removeCollection', collection: op.collection }];
    case 'removeCollection': {
      const definition = collectionOf(before, op.collection);
      return definition === undefined
        ? []
        : [
            {
              op: 'addCollection',
              collection: op.collection,
              definition: structuredClone(definition),
            },
          ];
    }
    case 'addField':
      return [{ op: 'removeField', collection: op.collection, field: op.field }];
    case 'removeField': {
      const definition = collectionOf(before, op.collection);
      const schema = definition === undefined ? undefined : fieldSchemaOf(definition, op.field);
      if (definition === undefined || schema === undefined) return [];
      const names = Object.keys(definition.record.properties);
      const next = names[names.indexOf(op.field) + 1];
      const add: PlanOp = {
        op: 'addField',
        collection: op.collection,
        field: op.field,
        label: fieldLabel(before, op.collection, op.field),
        schema: structuredClone(schema),
        required: (definition.record.required ?? []).includes(op.field),
        ...(next === undefined ? {} : { before: next }),
      };
      return withViewRestore(add, before, after);
    }
    case 'setFieldLabel':
      return labelRestore(op.collection, op.field, op.in, before);
    case 'setFieldRequired': {
      const required = (collectionOf(before, op.collection)?.record.required ?? []).includes(
        op.field,
      );
      return [{ ...op, required }];
    }
    case 'addEnumValue':
      return [
        { op: 'removeEnumValue', collection: op.collection, field: op.field, value: op.value },
      ];
    case 'removeEnumValue': {
      const schema = collectionOf(before, op.collection)?.record.properties[op.field];
      const values: readonly string[] = schema?.type === 'string' ? (schema.enum ?? []) : [];
      const next = values[values.indexOf(op.value) + 1];
      const add: PlanOp = {
        op: 'addEnumValue',
        collection: op.collection,
        field: op.field,
        value: op.value,
        ...(next === undefined ? {} : { before: next }),
      };
      return withViewRestore(add, before, after);
    }
    case 'setIndexes':
      return [{ ...op, indexes: [...(collectionOf(before, op.collection)?.indexes ?? [])] }];
    case 'addPage':
      return [{ op: 'removePage', page: op.page }];
    case 'removePage': {
      const page = pageOf(before, op.page);
      if (page === undefined) return [];
      return [
        { op: 'addPage', page: op.page, definition: structuredClone(page) },
        ...restoreLinks(before, op.page),
      ];
    }
    case 'setPageTitle':
      return [{ ...op, title: pageOf(before, op.page)?.title ?? op.title }];
    case 'setAudience': {
      const audience = pageOf(before, op.page)?.audience;
      return [{ ...op, roles: audience === undefined ? null : [...audience.roles] }];
    }
    case 'setNavigation': {
      const navigation = pageOf(before, op.page)?.navigation;
      return [{ ...op, navigation: navigation === undefined ? null : { ...navigation } }];
    }
    case 'addView':
      return op.view.id === undefined
        ? []
        : [{ op: 'removeView', page: op.page, view: op.view.id }];
    case 'removeView': {
      const page = pageOf(before, op.page);
      const found = page === undefined ? undefined : viewOf(page, op.view);
      if (page === undefined || found === undefined) return [];
      const next = viewsOf(page)[found.index + 1]?.id;
      return [
        {
          op: 'addView',
          page: op.page,
          view: structuredClone(found.view),
          ...(next === undefined ? {} : { before: next }),
        },
      ];
    }
    case 'setViewFields':
    case 'setViewFilter':
      return restoreView(op, before);
    case 'setAfterSave': {
      const page = pageOf(before, op.page);
      const view = page === undefined ? undefined : viewOf(page, op.view)?.view;
      if (view === undefined) return [];
      const was = 'afterSave' in view ? view.afterSave : undefined;
      return [{ ...op, afterSave: was === undefined ? null : structuredClone(was) }];
    }
    case 'addLink':
      return [{ op: 'removeLink', page: op.page, view: op.view, to: op.link.page }];
    case 'removeLink': {
      const page = pageOf(before, op.page);
      const found = page === undefined ? undefined : viewOf(page, op.view)?.view;
      const links = found === undefined ? [] : linksOf(found);
      const index = links.findIndex((link) => link.page === op.to);
      const link = links[index];
      if (link === undefined) return [];
      const next = links[index + 1]?.page;
      return [
        {
          op: 'addLink',
          page: op.page,
          view: op.view,
          link: structuredClone(link),
          ...(next === undefined ? {} : { before: next }),
        },
      ];
    }
    case 'addActionStep':
      return [{ op: 'removeActionStep', page: op.page, view: op.view, step: op.step.id }];
    case 'bindStepInput':
    case 'removeActionStep':
      return restoreStep(op, before);
    case 'setSummaryTiles':
    case 'setSummaryGroups':
      return restoreSummary(op, before);
    case 'setBoard':
      return restoreBoard(op, before);
    case 'setFieldCondition':
    case 'addComputedField':
    case 'removeComputedField':
      return expressionInverse(op, before);
    case 'replaceRegion':
      return [
        { op: 'replaceRegion', region: op.region, definition: before.regions?.[op.region] ?? null },
      ];
    case 'arrangeMenu':
      return [{ op: 'arrangeMenu', menu: op.menu, profile: before.navigation?.[op.menu] ?? null }];
    case 'replacePlan':
      return [{ op: 'replacePlan', plan: before }];
    default:
      return [];
  }
}

/** `add`, then `setViewFields` for the views it does not restore by itself. */
function withViewRestore(add: PlanOp, before: FeaturePlan, after: FeaturePlan): PlanOp[] {
  const restored = applyOne(after, add, REPLAY);
  if ('failure' in restored) return [add];
  return [add, ...restoreViewFields(before, restored.plan)];
}

/** `setFieldLabel`s putting back each view's old label of a field. */
function labelRestore(
  collection: string,
  field: string,
  only: { readonly page: string; readonly view: string } | undefined,
  before: FeaturePlan,
): PlanOp[] {
  const labels: { page: string; view: string; label: string }[] = [];
  for (const { pageId, viewId, view } of viewsOver(before, collection)) {
    if (only !== undefined && (only.page !== pageId || only.view !== viewId)) continue;
    const entry = view.fields.find((item) => recordFieldOf(item) === field);
    if (entry !== undefined) labels.push({ page: pageId, view: viewId, label: entry.label });
  }
  const [first] = labels;
  if (first !== undefined && labels.every(({ label }) => label === first.label)) {
    return [
      {
        op: 'setFieldLabel',
        collection,
        field,
        label: first.label,
        ...(only === undefined ? {} : { in: only }),
      },
    ];
  }
  return labels.map(({ page, view, label }) => ({
    op: 'setFieldLabel',
    collection,
    field,
    label,
    in: { page, view },
  }));
}

/** The previous fields or filter of the view an operation addressed. */
function restoreView(
  op: Extract<PlanOp, { op: 'setViewFields' | 'setViewFilter' }>,
  before: FeaturePlan,
): PlanOp[] {
  const page = pageOf(before, op.page);
  const view = page === undefined ? undefined : viewOf(page, op.view)?.view;
  if (view === undefined) return [];
  if (op.op === 'setViewFields') return [{ ...op, fields: structuredClone([...entriesOf(view)]) }];
  const where = 'where' in view && view.where !== undefined ? structuredClone(view.where) : null;
  const limit = 'limit' in view && view.limit !== undefined ? view.limit : null;
  const sort = 'sort' in view && view.sort !== undefined ? { ...view.sort } : null;
  return [{ ...op, where, limit, ...(op.sort === undefined ? {} : { sort }) }];
}

/** The summary's previous tiles or groups (none: an empty list). */
function restoreSummary(
  op: Extract<PlanOp, { op: 'setSummaryTiles' | 'setSummaryGroups' }>,
  before: FeaturePlan,
): PlanOp[] {
  const page = pageOf(before, op.page);
  const view = page === undefined ? undefined : viewOf(page, op.view)?.view;
  if (view === undefined || !isSummaryView(view)) return [];
  return op.op === 'setSummaryTiles'
    ? [{ ...op, tiles: structuredClone(view.tiles ?? []) }]
    : [{ ...op, groups: structuredClone(view.groups ?? []) }];
}

/** The board's previous grouping, labels, moves and column limit (only the members `op` set). */
function restoreBoard(op: Extract<PlanOp, { op: 'setBoard' }>, before: FeaturePlan): PlanOp[] {
  const page = pageOf(before, op.page);
  const view = page === undefined ? undefined : viewOf(page, op.view)?.view;
  if (view === undefined || !isBoardView(view)) return [];
  return [
    {
      op: 'setBoard',
      page: op.page,
      view: op.view,
      ...(op.groupBy === undefined ? {} : { groupBy: view.groupBy }),
      ...(op.options === undefined
        ? {}
        : { options: view.options === undefined ? null : { ...view.options } }),
      ...(op.moves === undefined
        ? {}
        : { moves: view.moves === undefined ? null : structuredClone(view.moves) }),
      ...(op.columnLimit === undefined ? {} : { columnLimit: view.columnLimit ?? null }),
    },
  ];
}

/** The previous binding, or the removed step before its old successor. */
function restoreStep(
  op: Extract<PlanOp, { op: 'bindStepInput' | 'removeActionStep' }>,
  before: FeaturePlan,
): PlanOp[] {
  const page = pageOf(before, op.page);
  const view = page === undefined ? undefined : viewOf(page, op.view)?.view;
  const steps = view !== undefined && 'steps' in view ? (view.steps ?? []) : [];
  const index = steps.findIndex((step) => step.id === op.step);
  const step = steps[index];
  if (step === undefined) return [];
  if (op.op === 'bindStepInput') {
    const previous =
      'input' in step && Object.hasOwn(step.input, op.input) ? step.input[op.input] : undefined;
    return [{ ...op, binding: previous === undefined ? null : structuredClone(previous) }];
  }
  const next = steps[index + 1]?.id;
  return [
    {
      op: 'addActionStep',
      page: op.page,
      view: op.view,
      step: structuredClone(step),
      ...(next === undefined ? {} : { before: next }),
    },
  ];
}

/** The verified inverse of one operation: its candidate, or `replacePlan(before)`. */
function inverseOf(op: PlanOp, before: FeaturePlan, after: FeaturePlan): PlanOp[] {
  const ops = candidate(op, before, after);
  const replayed = applySequence(after, ops, REPLAY);
  const restored = replayed.ok ? replayed.states.at(-1) : undefined;
  if (ops.length > 0 && restored !== undefined && same(restored, before)) return ops;
  return [{ op: 'replacePlan', plan: before }];
}

/**
 * The batch that undoes `ops` applied to `planBefore`.
 *
 * @throws {TypeError} when `ops` do not apply to `planBefore`
 */
export function invertOps(planBefore: FeaturePlan, ops: readonly PlanOp[]): PlanOp[] {
  const sequence = applySequence(planBefore, ops, REPLAY);
  if (!sequence.ok) {
    throw new TypeError(`operation ${sequence.index} does not apply: ${sequence.failure.message}`);
  }
  const { states } = sequence;
  const inverse: PlanOp[] = [];
  for (let index = ops.length - 1; index >= 0; index -= 1) {
    const op = ops[index];
    const before = states[index];
    const after = states[index + 1];
    if (op === undefined || before === undefined || after === undefined) continue;
    inverse.push(...inverseOf(op, before, after));
  }
  return inverse;
}
