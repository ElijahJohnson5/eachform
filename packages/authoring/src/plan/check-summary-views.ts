/**
 * The plan checker's summary views (ADR-0036): at-a-glance numbers over one of the plan's own
 * collections. A summary reads exactly what a list of the same records may (the access class's
 * `list` operation on the page's surface, its `where` like a list's), so it can never show more
 * than a list would. Its tiles and groups: unique ids (they are measure keys), at least one, at
 * most the catalog's limits; `sum` of an `integer` or `number` field and `count` of none; tile
 * filters and group fields on indexes; `money` only for an integer sum and with a currency; group
 * labels only for values the field can hold; tile links to the plan's pages with literal context.
 */

import type {
  PlanCollection,
  PlanSummaryGroup,
  PlanSummaryTile,
  SummaryView,
} from '@eachform/protocol';

import {
  checkAccess,
  checkQueryWhere,
  routeContextField,
  viewCollection,
} from './check-collection-views.ts';
import { checkLink } from './check-links.ts';
import type { CheckContext, PageScope } from './check-support.ts';
import { checkLiteral, list, pointerSegment } from './check-support.ts';
import { allowedValues, typesOf } from './schema-types.ts';
import { moneyCurrency } from './summary-kinds.ts';

/** Default most tiles and groups when the catalog does not say. */
const DEFAULT_TILES = 6;
const DEFAULT_GROUPS = 2;

type Item = PlanSummaryTile | PlanSummaryGroup;

/** A summary view at `vat`. */
export function checkSummaryView(
  ctx: CheckContext,
  view: SummaryView,
  vat: string,
  page: PageScope,
): void {
  if (ctx.storage !== undefined && !ctx.storage.viewKinds.includes('summary')) {
    ctx.report(
      'plan.view.unsupported',
      `${vat}/kind`,
      "this app's catalog does not offer summary views",
      `Use one of the view kinds it offers (${list(ctx.storage.viewKinds)}), or update the app's Eachform server SDK and export its catalog again.`,
    );
  }
  const collection = viewCollection(ctx, view, vat);
  if (collection === undefined) return;
  ctx.usedCollections.add(view.collection);
  const access = checkAccess(ctx, view, vat, page, collection);
  const contextField = routeContextField(ctx, page);
  checkQueryWhere({ ctx, vat, page, collection, contextField }, view, access);

  const tiles = view.tiles ?? [];
  const groups = view.groups ?? [];
  checkShape(ctx, view, vat, tiles.length, groups.length);
  const ids = new Set<string>();
  const items: [Item, string][] = [
    ...tiles.map((tile, index): [Item, string] => [tile, `${vat}/tiles/${index}`]),
    ...groups.map((group, index): [Item, string] => [group, `${vat}/groups/${index}`]),
  ];
  for (const [item, at] of items) {
    if (ids.has(item.id)) {
      ctx.report(
        'plan.summary.id',
        `${at}/id`,
        `id \`${item.id}\` is used twice in this summary`,
        'Give every tile and group of a summary its own id, e.g. "open" or "bystatus".',
      );
    }
    ids.add(item.id);
    checkMeasure(ctx, view, collection, item, at);
    checkFormat(ctx, collection, item, at);
  }
  for (const [index, tile] of tiles.entries()) {
    const at = `${vat}/tiles/${index}`;
    checkTileWhere(ctx, view, collection, tile, at);
    if (tile.link !== undefined) {
      checkLink(ctx, tile.link, `${at}/link`, (_, bindingAt) => {
        ctx.report(
          'plan.summary.link_context',
          bindingAt,
          "a tile link's context is a literal: a tile shows a number, not a record",
          'Bind it to a literal ({ "const": … }), or leave it out and filter the linked list itself.',
        );
        return undefined;
      });
    }
  }
  for (const [index, group] of groups.entries()) {
    checkGroupBy(ctx, view, collection, group, `${vat}/groups/${index}`);
  }
}

/** At least one tile or group, at most the catalog's limits. */
function checkShape(
  ctx: CheckContext,
  view: SummaryView,
  vat: string,
  tiles: number,
  groups: number,
): void {
  if (tiles === 0 && groups === 0) {
    ctx.report(
      'plan.summary.empty',
      vat,
      'a summary shows at least one tile or group',
      `Add a tile, e.g. { "id": "all", "label": "All ${view.collection}", "op": "count" }.`,
    );
  }
  const maxTiles = ctx.storage?.limits['summaryTiles'] ?? DEFAULT_TILES;
  const maxGroups = ctx.storage?.limits['summaryGroups'] ?? DEFAULT_GROUPS;
  if (tiles > maxTiles) {
    ctx.report(
      'plan.summary.limit',
      `${vat}/tiles`,
      `the summary has ${tiles} tiles; a summary shows at most ${maxTiles}`,
      'Keep the numbers people check most, or split them over two summaries.',
    );
  }
  if (groups > maxGroups) {
    ctx.report(
      'plan.summary.limit',
      `${vat}/groups`,
      `the summary has ${groups} groups; a summary shows at most ${maxGroups}`,
      'Keep the breakdowns people check most, or split them over two summaries.',
    );
  }
}

/** The JSON types of numeric field `field`, or why it cannot be summed. */
function numericField(collection: PlanCollection, field: string): 'integer' | 'number' | undefined {
  const types = typesOf(collection.record.properties[field], collection.record);
  if (types === undefined || types.size === 0) return undefined;
  if ([...types].every((type) => type === 'integer')) return 'integer';
  if ([...types].every((type) => type === 'integer' || type === 'number')) return 'number';
  return undefined;
}

/** `sum` of a numeric field, `count` of none. */
function checkMeasure(
  ctx: CheckContext,
  view: SummaryView,
  collection: PlanCollection,
  item: Item,
  at: string,
): void {
  const numeric = Object.keys(collection.record.properties)
    .filter((name) => numericField(collection, name) !== undefined)
    .toSorted();
  if (item.op === 'count') {
    if (item.field !== undefined) {
      ctx.report(
        'plan.summary.count_field',
        `${at}/field`,
        '`count` counts records and takes no `field`',
        'Remove `field`, or use "op": "sum" to add up a numeric field.',
      );
    }
    return;
  }
  if (item.field === undefined) {
    ctx.report(
      'plan.summary.sum_field',
      at,
      '`sum` needs `field`: the numeric field to add up',
      `Name one of the numeric fields of \`${view.collection}\`: ${list(numeric)}.`,
    );
    return;
  }
  if (!Object.hasOwn(collection.record.properties, item.field)) {
    ctx.report(
      'plan.field.unknown',
      `${at}/field`,
      `collection \`${view.collection}\` has no field \`${item.field}\``,
      `Add up one of its numeric fields: ${list(numeric)}.`,
    );
    return;
  }
  if (numericField(collection, item.field) === undefined) {
    ctx.report(
      'plan.summary.sum_field',
      `${at}/field`,
      `field \`${item.field}\` is not a number, so it cannot be added up`,
      numeric.length > 0
        ? `Add up a numeric field (${list(numeric)}), or count records with "op": "count".`
        : 'Count records with "op": "count" instead.',
    );
  }
}

/** `money`: an integer sum with a currency; a currency only with `money`. */
function checkFormat(ctx: CheckContext, collection: PlanCollection, item: Item, at: string): void {
  if (item.format !== 'money') {
    if (item.currency !== undefined) {
      ctx.report(
        'plan.summary.currency',
        `${at}/currency`,
        '`currency` belongs to a money number',
        'Remove `currency`, or set "format": "money".',
      );
    }
    return;
  }
  if (item.op !== 'sum' || item.field === undefined) {
    ctx.report(
      'plan.summary.money',
      `${at}/format`,
      'only a sum can be money: a count is a number of records',
      'Remove "format": "money", or add up an amount field with "op": "sum".',
    );
  } else if (
    Object.hasOwn(collection.record.properties, item.field) &&
    numericField(collection, item.field) === 'number'
  ) {
    ctx.report(
      'plan.summary.money',
      `${at}/field`,
      `money is summed exactly in minor units (e.g. cents), but field \`${item.field}\` may hold fractions`,
      'Store the amount as an integer number of minor units, or show it as a plain number.',
    );
  }
  // A money field (ADR-0035) names its own currency; another one would mislabel its amounts.
  const own = moneyCurrency(collection, item.field);
  if (item.currency === undefined && own === undefined) {
    ctx.report(
      'plan.summary.currency',
      `${at}/format`,
      'a money number needs `currency` (an ISO 4217 code such as "USD")',
      'Add "currency": "USD" (or the currency the amounts are in).',
    );
  } else if (own !== undefined && item.currency !== undefined && item.currency !== own) {
    ctx.report(
      'plan.summary.currency',
      `${at}/currency`,
      `field \`${item.field ?? ''}\` holds amounts in ${own}, not ${item.currency}`,
      `Remove "currency" (the field's ${own} is used), or sum another field.`,
    );
  }
}

/** An indexed field of the collection (records are only counted by indexed fields). */
function checkIndexed(
  ctx: CheckContext,
  view: SummaryView,
  collection: PlanCollection,
  field: string,
  at: string,
  what: string,
): boolean {
  if (!Object.hasOwn(collection.record.properties, field)) {
    ctx.report(
      'plan.field.unknown',
      at,
      `collection \`${view.collection}\` has no field \`${field}\``,
      `${what} one of its indexed fields: ${list(collection.indexes)}.`,
    );
    return false;
  }
  if (!collection.indexes.includes(field)) {
    ctx.report(
      'plan.query.not_indexed',
      at,
      `field \`${field}\` of collection \`${view.collection}\` is not indexed; summaries count by indexed fields only`,
      `${what} an indexed field (${list(collection.indexes)}), or add \`${field}\` to the collection's indexes.`,
    );
    return false;
  }
  return true;
}

/** A tile's filter: equality on indexed fields with literals of the field's type. */
function checkTileWhere(
  ctx: CheckContext,
  view: SummaryView,
  collection: PlanCollection,
  tile: PlanSummaryTile,
  at: string,
): void {
  for (const [field, constant] of Object.entries(tile.where ?? {})) {
    if (constant === undefined) continue;
    const fieldAt = `${at}/where/${pointerSegment(field)}`;
    if (!checkIndexed(ctx, view, collection, field, fieldAt, 'Filter on')) continue;
    const property = collection.record.properties[field];
    checkLiteral(
      constant.const,
      property,
      collection.record,
      fieldAt,
      `field \`${field}\``,
      ctx.report,
    );
  }
}

/** A group's field: indexed and scalar; labels only for values it can hold. */
function checkGroupBy(
  ctx: CheckContext,
  view: SummaryView,
  collection: PlanCollection,
  group: PlanSummaryGroup,
  at: string,
): void {
  if (!checkIndexed(ctx, view, collection, group.by, `${at}/by`, 'Group by')) return;
  const property = collection.record.properties[group.by];
  const values = allowedValues(property, collection.record);
  for (const key of Object.keys(group.options ?? {})) {
    if (values !== undefined && !values.some((value) => String(value) === key)) {
      ctx.report(
        'plan.summary.options',
        `${at}/options/${pointerSegment(key)}`,
        `field \`${group.by}\` never holds \`${key}\``,
        `Label its values: ${list(values.map(String))}.`,
      );
    }
  }
}
