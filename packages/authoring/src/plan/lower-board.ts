/**
 * Lowering of a board view (ADR-0038): the list query a `list` view with the same `where` and
 * `sort` reads (at the catalog's list limit), and one `board` node over it. Columns are the
 * `groupBy` field's choices in the order the field declares them, labelled by the view's
 * `options`, else as the plan's forms and lists label them, else in words. The first field is the
 * card's title; the rest show as key-value rows with their formats (ADR-0035), like a list row.
 * Links are a list row's links. Moves and the column limit carry over as they are.
 */

import type { BoardView, FeaturePlan, PlanBinding } from '@eachform/protocol';

import {
  cardBinding,
  expression,
  inputExpression,
  keyValueItem,
  linkNode,
} from './lower-fields.ts';
import type { Scope } from './lower-fields.ts';
import type { ReferenceSource } from './references.ts';
import { choiceLabelsOf } from './summary-kinds.ts';

/** Records a board reads (the catalog's list limit, which is also the largest query limit). */
export const BOARD_QUERY_LIMIT = 50;

/**
 * `in_progress` → `In progress`: an unlabelled choice as Studio words it (`ops/describe.ts`
 * `choiceWords`, kept in step by a test); a value with capitals stays as it is.
 */
export function columnWords(value: string): string {
  if (value !== value.toLowerCase()) return value;
  const spaced = value.replaceAll(/[_-]+/g, ' ').trim();
  return spaced === '' ? value : `${spaced.charAt(0).toUpperCase()}${spaced.slice(1)}`;
}

/** The data source and `board` node of board view `view` under data key `key`. */
export function boardView(
  view: BoardView,
  key: string,
  plan: FeaturePlan | undefined,
  reference: ((entity: string) => ReferenceSource) | undefined,
): { source: unknown; node: unknown } {
  const collection = plan?.collections?.[view.collection];
  if (plan === undefined || collection === undefined) {
    throw new Error(`unknown collection ${view.collection} (check the plan first)`);
  }
  const property = collection.record.properties[view.groupBy];
  if (property?.type !== 'string' || property.enum === undefined) {
    throw new Error(`board field ${view.groupBy} is not a choice (check the plan first)`);
  }
  const where = Object.fromEntries(
    Object.entries(view.where ?? {}).flatMap(
      ([field, binding]: [string, PlanBinding | undefined]) =>
        binding === undefined ? [] : [[field, inputExpression(binding)]],
    ),
  );
  const source = {
    query: {
      collection: view.collection,
      ...(Object.keys(where).length > 0 ? { where } : {}),
      limit: BOARD_QUERY_LIMIT,
      ...(view.sort === undefined
        ? {}
        : {
            orderBy: {
              field: view.sort.field,
              ...(view.sort.direction === undefined ? {} : { direction: view.sort.direction }),
            },
          }),
    },
  };
  const labels = choiceLabelsOf(plan, view.collection, view.groupBy) ?? {};
  const columns = property.enum.map((value) => ({
    value,
    label: view.options?.[value] ?? labels[value] ?? columnWords(value),
  }));
  const item: Scope = {
    prefix: 'item',
    record: true,
    properties: collection.record.properties,
    ...(reference === undefined ? {} : { reference }),
  };
  const [first, ...rest] = view.fields;
  const node: Record<string, unknown> = {
    type: 'board',
    id: key,
    source: key,
    field: view.groupBy,
    columns,
    title: expression(cardBinding(first), item),
  };
  if (rest.length > 0) node['fields'] = rest.map((field) => keyValueItem(field, item));
  if (view.links !== undefined && view.links.length > 0) {
    node['links'] = view.links.map((link) => {
      const { type: _, ...boardLink } = linkNode(link, item, plan);
      return boardLink;
    });
  }
  if (view.moves !== undefined) node['moves'] = view.moves;
  if (view.columnLimit !== undefined) node['columnLimit'] = view.columnLimit;
  return { source, node };
}
