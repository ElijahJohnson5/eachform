// The order of a page query's records (ADR-0035): by one top-level field of the record body
// instead of creation time, from the panel's own tree and collection declaration. The comparator
// comes from `@eachform/protocol/values`, shared with Studio's previews.

import type { CollectionDefinition, ResolvedPanel } from '@eachform/protocol';
import type { RecordOrder } from '@eachform/protocol/values';

export { recordComparator } from '@eachform/protocol/values';
export type { RecordOrder } from '@eachform/protocol/values';

/**
 * The order the tree's query `key` asks for, from the panel's own tree and collection
 * declaration (never from the browser); `undefined` for creation order.
 */
export function queryOrder(panel: ResolvedPanel, key: string): RecordOrder | undefined {
  const source = panel.tree.data[key];
  if (source === undefined || !('query' in source)) return undefined;
  const order = source.query.orderBy;
  if (order === undefined) return undefined;
  return recordOrder(order, panel.collections?.[source.query.collection]);
}

/** A tree `orderBy` with the collection's choices for its field. */
export function recordOrder(
  order: { readonly field: string; readonly direction?: 'asc' | 'desc' },
  collection: CollectionDefinition | undefined,
): RecordOrder {
  const properties = collection?.record.properties;
  const property =
    properties !== undefined && Object.hasOwn(properties, order.field)
      ? properties[order.field]
      : undefined;
  const choices = property?.type === 'string' ? property.enum : undefined;
  return {
    field: order.field,
    descending: order.direction === 'desc',
    ...(choices === undefined ? {} : { choices }),
  };
}
