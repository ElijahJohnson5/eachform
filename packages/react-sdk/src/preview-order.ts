// The order of a preview's record lists (`orderBy`, ADR-0035), with the comparator the host SDK
// uses for real pages (`@eachform/protocol/values`). A preview does not hold the collection
// declarations, so the choices of choice fields (their declared order) come from Studio.

import { recordComparator } from '@eachform/protocol/values';
import type { OrderableRecord, RecordOrder } from '@eachform/protocol/values';

/** Per collection and field, the values of a choice field in declared order. */
export type PreviewChoices = Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The order a (possibly unvalidated) tree query asks for; `undefined` for none. */
export function previewOrder(query: unknown, choices?: PreviewChoices): RecordOrder | undefined {
  if (!isObject(query) || typeof query['collection'] !== 'string') return undefined;
  const order = query['orderBy'];
  if (!isObject(order) || typeof order['field'] !== 'string') return undefined;
  const field = order['field'];
  const fields = choices?.[query['collection']];
  const values = fields !== undefined && Object.hasOwn(fields, field) ? fields[field] : undefined;
  return {
    field,
    descending: order['direction'] === 'desc',
    ...(values === undefined ? {} : { choices: values }),
  };
}

/** A record's ordering members, read defensively (preview records are plain JSON). */
function orderable(record: object): OrderableRecord {
  const id: unknown = Reflect.get(record, 'id');
  const createdAt: unknown = Reflect.get(record, 'createdAt');
  const body: unknown = Reflect.get(record, 'body');
  return {
    id: typeof id === 'string' ? id : '',
    createdAt: typeof createdAt === 'string' ? createdAt : '',
    body: isObject(body) ? body : {},
  };
}

/** `records` in `order`; as they are without one. */
export function ordered<T extends object>(
  records: readonly T[],
  order: RecordOrder | undefined,
): T[] {
  if (order === undefined) return [...records];
  const compare = recordComparator(order);
  return records.toSorted((a, b) => compare(orderable(a), orderable(b)));
}
