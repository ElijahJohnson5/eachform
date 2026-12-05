// The order of a page query's records (ADR-0035): by one top-level field of the record body
// instead of creation time. Shared with Studio's previews so a list orders the same everywhere.

import type { CollectionDefinition, ResolvedPanel } from '@eachform/protocol';
import { compareFieldValues } from '@eachform/protocol/values';

/** How a query orders its records: a field, its direction and, for a choice, its values. */
export interface RecordOrder {
  readonly field: string;
  readonly descending: boolean;
  /** The field's `enum`, in declared order, when it is a choice. */
  readonly choices?: readonly string[];
}

/** A record as far as ordering goes: creation time, id and body. */
interface Orderable {
  readonly id: string;
  readonly createdAt: string;
  readonly body: Readonly<Record<string, unknown>>;
}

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

function byCreation(a: Orderable, b: Orderable): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * A comparator for `order`: the field's values in its direction, records without a value of the
 * field's type last in either direction, ties (and no order) by (createdAt, id).
 */
export function recordComparator(
  order: RecordOrder | undefined,
): (a: Orderable, b: Orderable) => number {
  if (order === undefined) return byCreation;
  const { field, descending, choices } = order;
  const valueOf = (record: Orderable): unknown =>
    Object.hasOwn(record.body, field) ? record.body[field] : undefined;
  // A value ranks before a missing one exactly when it is of the field's type.
  const present = (value: unknown): boolean => compareFieldValues(value, undefined, choices) < 0;
  return (a, b) => {
    const x = valueOf(a);
    const y = valueOf(b);
    const ascending = compareFieldValues(x, y, choices);
    // Records without a value stay last in either direction.
    const compared = descending && present(x) && present(y) ? -ascending : ascending;
    return compared === 0 ? byCreation(a, b) : compared;
  };
}
