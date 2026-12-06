/**
 * The plan checker's board views (ADR-0038): cards in columns by a choice field of one of the
 * plan's collections. A board reads exactly what a list of the same records may (the access
 * class's `list`, a list's `where` and `sort`, its fields and links are a list's), so it never
 * shows more than a list would. Then its own rules: `groupBy` is a string choice field (`enum`)
 * that is not the anchor, with at most the catalog's columns; `options` label only its values;
 * every move goes between its values (`to` not among `from`, one move per `to`, at most the
 * catalog's moves); and moves need the access class's `transition` operation on the surface.
 */

import type { AccessClass, BoardView, CollectionView, PlanCollection } from '@eachform/protocol';

import { isComputedValue } from './binding.ts';
import { checkCollectionFields } from './check-collection-fields.ts';
import {
  checkAccess,
  checkQueryWhere,
  routeContextField,
  viewCollection,
} from './check-collection-views.ts';
import { checkSort } from './check-kinds.ts';
import type { CheckContext, PageScope } from './check-support.ts';
import { list } from './check-support.ts';
import { allowedValues, typesOf } from './schema-types.ts';

/** Defaults when the catalog does not say (the ui-tree schema's bounds). */
const DEFAULT_COLUMNS = 12;
const DEFAULT_MOVES = 12;
/** Boards on one page (the ui-tree's semantic bound). */
export const MAX_BOARDS_PER_PAGE = 2;

/** The values of choice field `field`, or why it cannot group a board. */
function choiceValues(
  collection: PlanCollection,
  field: string,
): { readonly values: readonly string[] } | { readonly problem: string } {
  const properties = collection.record.properties;
  const property = Object.hasOwn(properties, field) ? properties[field] : undefined;
  if (property === undefined) return { problem: 'unknown' };
  if (field === collection.anchor.field) return { problem: 'anchor' };
  const types = typesOf(property, collection.record);
  const values = allowedValues(property, collection.record);
  if (
    types === undefined ||
    [...types].some((type) => type !== 'string') ||
    values === undefined ||
    values.some((value) => typeof value !== 'string')
  ) {
    return { problem: 'not_choice' };
  }
  return { values: values.filter((value): value is string => typeof value === 'string') };
}

/** The string choice fields of `collection` a board could group by. */
function groupable(collection: PlanCollection): string[] {
  return Object.keys(collection.record.properties)
    .filter((field) => 'values' in choiceValues(collection, field))
    .toSorted();
}

/** A board view at `vat`. */
export function checkBoardView(
  ctx: CheckContext,
  view: BoardView,
  vat: string,
  page: PageScope,
): void {
  if (ctx.storage !== undefined && !ctx.storage.viewKinds.includes('board')) {
    ctx.report(
      'plan.view.unsupported',
      `${vat}/kind`,
      "this app's catalog does not offer board views",
      `Use one of the view kinds it offers (${list(ctx.storage.viewKinds)}), or update the app's Eachform server SDK and export its catalog again.`,
    );
  }
  const collection = viewCollection(ctx, view, vat);
  if (collection === undefined) return;
  ctx.usedCollections.add(view.collection);
  const access = checkAccess(ctx, view, vat, page, collection);
  const contextField = routeContextField(ctx, page);

  // What a board shows is what a list of the same records shows: same query, fields and links.
  const asList: CollectionView = {
    kind: 'list',
    collection: view.collection,
    fields: view.fields,
    ...(view.where === undefined ? {} : { where: view.where }),
    ...(view.sort === undefined ? {} : { sort: view.sort }),
    ...(view.links === undefined ? {} : { links: view.links }),
  };
  const scope = { ctx, view: asList, vat, page, collection, contextField };
  checkQueryWhere(scope, asList, access);
  checkSort(scope);
  checkCollectionFields(scope);
  checkCardFields(ctx, view, vat);

  const values = checkGroupBy(ctx, view, vat, collection);
  if (values === undefined) return;
  checkOptions(ctx, view, vat, values);
  checkMoves(ctx, view, vat, values, collection, access, page);
}

/** `groupBy`: a string choice field, not the anchor, with at most the catalog's columns. */
/** A card shows record fields as they are (ADR-0038): no computed values or conditions yet. */
function checkCardFields(ctx: CheckContext, view: BoardView, vat: string): void {
  for (const [index, field] of view.fields.entries()) {
    if (isComputedValue(field.value) || field.visibleWhen !== undefined) {
      ctx.report(
        'plan.board.field',
        `${vat}/fields/${index}`,
        'a board card shows record fields as they are, without computed values or conditions',
        'Show the record field itself on the card, and put the computed value or condition in a list or detail view of the same records.',
      );
    }
  }
}

function checkGroupBy(
  ctx: CheckContext,
  view: BoardView,
  vat: string,
  collection: PlanCollection,
): readonly string[] | undefined {
  const found = choiceValues(collection, view.groupBy);
  const choices = groupable(collection);
  const alternative =
    choices.length > 0
      ? `Group by one of its choice fields: ${list(choices)}.`
      : `Add a choice field (a string with \`enum\`) to \`${view.collection}\` to group by, e.g. a status.`;
  if ('problem' in found) {
    const why: Readonly<Record<string, string>> = {
      unknown: `collection \`${view.collection}\` has no field \`${view.groupBy}\``,
      anchor: `\`${view.groupBy}\` is the collection's anchor: it never changes, so it cannot be a board's columns`,
      not_choice: `field \`${view.groupBy}\` is not a choice field (a string with \`enum\`), so it has no columns`,
    };
    ctx.report('plan.board.group_field', `${vat}/groupBy`, why[found.problem] ?? '', alternative);
    return undefined;
  }
  const maxColumns = ctx.storage?.limits['boardColumns'] ?? DEFAULT_COLUMNS;
  if (found.values.length > maxColumns) {
    ctx.report(
      'plan.board.limit',
      `${vat}/groupBy`,
      `field \`${view.groupBy}\` has ${found.values.length} choices; a board shows at most ${maxColumns} columns`,
      `Group by a field with fewer choices${choices.length > 1 ? ` (${list(choices)})` : ''}, or use a list filtered by it.`,
    );
  }
  return found.values;
}

/** `options` label only values `groupBy` can hold. */
function checkOptions(
  ctx: CheckContext,
  view: BoardView,
  vat: string,
  values: readonly string[],
): void {
  const unknown = Object.keys(view.options ?? {}).filter((value) => !values.includes(value));
  if (unknown.length === 0) return;
  ctx.report(
    'plan.board.options',
    `${vat}/options`,
    `options label values field \`${view.groupBy}\` does not have: ${list(unknown)}`,
    `Label only its choices: ${list([...values])}.`,
  );
}

/** Moves between the field's values, one per `to`, granted `transition` on the surface. */
function checkMoves(
  ctx: CheckContext,
  view: BoardView,
  vat: string,
  values: readonly string[],
  collection: PlanCollection,
  access: AccessClass | undefined,
  page: PageScope,
): void {
  const moves = view.moves ?? [];
  if (moves.length === 0) return;
  const maxMoves = ctx.storage?.limits['boardMoves'] ?? DEFAULT_MOVES;
  if (moves.length > maxMoves) {
    ctx.report(
      'plan.board.limit',
      `${vat}/moves`,
      `the board has ${moves.length} moves; a board has at most ${maxMoves}`,
      'Combine moves to the same column: one move lists every column it comes from.',
    );
  }
  const targets = new Set<string>();
  for (const [index, move] of moves.entries()) {
    const at = `${vat}/moves/${index}`;
    const unknown = [move.to, ...move.from].filter((value) => !values.includes(value));
    if (unknown.length > 0) {
      ctx.report(
        'plan.board.move',
        at,
        `a move names ${list([...new Set(unknown)])}, which field \`${view.groupBy}\` does not have`,
        `Move between its choices: ${list([...values])}.`,
      );
    }
    if (move.from.includes(move.to)) {
      ctx.report(
        'plan.board.move',
        `${at}/from`,
        `a move to \`${move.to}\` also comes from it`,
        `Leave \`${move.to}\` out of from: a card already there does not move.`,
      );
    }
    if (targets.has(move.to)) {
      ctx.report(
        'plan.board.move',
        `${at}/to`,
        `two moves go to \`${move.to}\``,
        'Give each column one move and list every column it comes from in its from.',
      );
    }
    targets.add(move.to);
  }
  if (access !== undefined && !access.operations.includes('transition')) {
    ctx.report(
      'plan.board.transition',
      `${vat}/moves`,
      `moving cards needs \`transition\`, which access class \`${collection.access}\` does not allow on \`${page.surface}\``,
      `Remove moves to make the board read only; access class \`${collection.access}\` allows ${list([...access.operations])}.`,
    );
  }
}
