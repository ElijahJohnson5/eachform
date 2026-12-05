/**
 * Lowering of a summary view (ADR-0036): one aggregate query over the view's collection (its
 * `where` like a list's, literals or `slot.*`) with one measure per tile and group, keyed by the
 * tile's or group's id, and one `summary` node naming them. Tile `where` constants become the
 * measure's literal `where`; a group's `by` its `groupBy`. A tile link points at the target
 * page's slug with literal context (the checker refuses anything else). A sum of a money field
 * is money in its currency, and a breakdown by a choice reads its labels (`summary-kinds.ts`).
 */

import type { FeaturePlan, PlanBinding, PlanLink, SummaryView } from '@eachform/protocol';

import { bindingKind } from './binding.ts';
import { choiceLabelsOf, summaryFormat } from './summary-kinds.ts';

/** A plan binding of a query value: a literal, or the route context as `slot.<path>`. */
function queryValue(binding: PlanBinding): unknown {
  const bound = bindingKind(binding);
  if (bound.kind === 'const') return bound.value;
  if (bound.kind === 'context') return { bind: `slot.${bound.path}` };
  throw new Error('a summary filters on literals or the route context (check the plan first)');
}

/** A tile link: the target page's slug and literal context. */
function tileLink(link: PlanLink, plan: FeaturePlan): Record<string, unknown> {
  const target = plan.pages[link.page];
  if (target === undefined) {
    throw new Error(`link to unknown page ${link.page} (check the plan first)`);
  }
  const context: Record<string, unknown> = {};
  for (const [name, binding] of Object.entries(link.context ?? {})) {
    if (binding === undefined) continue;
    const bound = bindingKind(binding);
    if (bound.kind !== 'const') {
      throw new Error('a tile link has literal context only (check the plan first)');
    }
    context[name] = bound.value;
  }
  return {
    label: link.label,
    page: target.slug,
    ...(Object.keys(context).length > 0 ? { context } : {}),
  };
}

/** The data source and `summary` node of summary view `view` under data key `key`. */
export function summaryView(
  view: SummaryView,
  key: string,
  plan: FeaturePlan | undefined,
): { source: unknown; node: unknown } {
  const collection = plan?.collections?.[view.collection];
  if (plan === undefined || collection === undefined) {
    throw new Error(`unknown collection ${view.collection} (check the plan first)`);
  }
  const aggregate: Record<string, unknown> = {};
  for (const tile of view.tiles ?? []) {
    const where = Object.fromEntries(
      Object.entries(tile.where ?? {}).flatMap(([field, constant]) =>
        constant === undefined ? [] : [[field, constant.const]],
      ),
    );
    aggregate[tile.id] = {
      op: tile.op,
      ...(tile.field === undefined ? {} : { field: tile.field }),
      ...(Object.keys(where).length > 0 ? { where } : {}),
    };
  }
  for (const group of view.groups ?? []) {
    aggregate[group.id] = {
      op: group.op,
      ...(group.field === undefined ? {} : { field: group.field }),
      groupBy: group.by,
      ...(group.top === undefined ? {} : { top: group.top }),
    };
  }
  const where = Object.fromEntries(
    Object.entries(view.where ?? {}).flatMap(([field, binding]) =>
      binding === undefined ? [] : [[field, queryValue(binding)]],
    ),
  );
  const source = {
    query: {
      collection: view.collection,
      ...(Object.keys(where).length > 0 ? { where } : {}),
      aggregate,
    },
  };
  const tiles: Record<string, unknown>[] = [];
  for (const tile of view.tiles ?? []) {
    const node: Record<string, unknown> = { measure: tile.id, label: tile.label };
    Object.assign(node, summaryFormat(collection, tile));
    if (tile.link !== undefined) node['link'] = tileLink(tile.link, plan);
    tiles.push(node);
  }
  const groups: Record<string, unknown>[] = [];
  for (const group of view.groups ?? []) {
    const node: Record<string, unknown> = { measure: group.id, label: group.label };
    Object.assign(node, summaryFormat(collection, group));
    // A breakdown by a choice reads as the plan's forms and lists label it, unless it says.
    const options = group.options ?? choiceLabelsOf(plan, view.collection, group.by);
    if (options !== undefined) node['options'] = options;
    groups.push(node);
  }
  return {
    source,
    node: {
      type: 'summary',
      source: key,
      ...(tiles.length > 0 ? { tiles } : {}),
      ...(groups.length > 0 ? { groups } : {}),
    },
  };
}
