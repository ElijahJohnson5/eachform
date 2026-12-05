// The order of a record list (`orderBy`, ADR-0035), shared by the host SDK's page queries and
// Studio's previews so a list orders the same everywhere. Pure; part of
// `@eachform/protocol/values`.

/** How a list orders its records: a field, its direction and, for a choice, its values. */
export interface RecordOrder {
  readonly field: string;
  readonly descending: boolean;
  /** The field's `enum`, in declared order, when it is a choice. */
  readonly choices?: readonly string[];
}

/** A record as far as ordering goes: creation time, id and body. */
export interface OrderableRecord {
  readonly id: string;
  readonly createdAt: string;
  readonly body: Readonly<Record<string, unknown>>;
}

/**
 * Orders two values of one record field: values of the field's type first, in their natural
 * order (text by code unit, so dates and instants by time; numbers; `false` before `true`; a
 * choice by the position of its value in `choices`), anything else (missing, another type)
 * after them. Returns <0, 0 or >0 for ascending order.
 */
export function compareFieldValues(a: unknown, b: unknown, choices?: readonly string[]): number {
  const rank = (value: unknown): number | string | undefined => {
    if (choices !== undefined) {
      const index = typeof value === 'string' ? choices.indexOf(value) : -1;
      return index === -1 ? undefined : index;
    }
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'string') return value;
    return undefined;
  };
  const x = rank(a);
  const y = rank(b);
  if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? 1 : -1;
  if (typeof x !== typeof y) return typeof x === 'number' ? -1 : 1;
  return x < y ? -1 : x > y ? 1 : 0;
}

function byCreation(a: OrderableRecord, b: OrderableRecord): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * A comparator for `order`: the field's values in its direction, records without a value of the
 * field's type last in either direction, ties (and no order) by (createdAt, id).
 */
export function recordComparator(
  order: RecordOrder | undefined,
): (a: OrderableRecord, b: OrderableRecord) => number {
  if (order === undefined) return byCreation;
  const { field, descending, choices } = order;
  const valueOf = (record: OrderableRecord): unknown =>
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
