// Field kinds (ADR-0035): which form fields hold which kinded record fields, which choice
// changes saved records survive, and which fields a query may order by. Mirrors
// crates/protocol/src/field_kinds.rs; both assert protocol/fixtures/compatibility/*.json.

import { canonicalize } from './canonical.ts';
import type {
  CollectionDefinition,
  DateInputNode,
  DateTimeInputNode,
  FieldSchema,
  MoneyInputNode,
  QueryOrder,
  ReferenceSelectNode,
  TextAreaNode,
} from './generated/types.ts';

/**
 * The annotation keywords a record field schema may carry (ADR-0035). JSON Schema 2020-12 treats
 * them as annotations; a validator in strict mode (Ajv `strict: true`) must declare them, e.g.
 * `ajv.addKeyword({ keyword, schemaType: 'string' })`, and validates them with no effect.
 */
export const FIELD_KIND_KEYWORDS: readonly string[] = ['kind', 'entity', 'currency'];

/** The form field nodes of ADR-0035. */
export type KindFieldNode =
  | DateInputNode
  | DateTimeInputNode
  | MoneyInputNode
  | TextAreaNode
  | ReferenceSelectNode;

/** Node types of {@link KindFieldNode}. */
export const KIND_FIELD_TYPES: ReadonlySet<string> = new Set([
  'dateInput',
  'dateTimeInput',
  'moneyInput',
  'textArea',
  'referenceSelect',
]);

/** Whether `node` is one of the ADR-0035 form fields. */
export function isKindField(node: { readonly type: string }): node is KindFieldNode {
  return KIND_FIELD_TYPES.has(node.type);
}

/**
 * The values `next` adds to the string `enum` of `previous` when the change only widens the
 * choice (every previous value kept, nothing else different, order free): records saved under
 * `previous` hold one of its values, so they stay valid. `undefined` for any other change.
 */
export function addedChoices(previous: FieldSchema, next: FieldSchema): string[] | undefined {
  if (previous.type !== 'string' || next.type !== 'string') return undefined;
  const before = previous.enum;
  const after = next.enum;
  if (before === undefined || after === undefined) return undefined;
  if (!before.every((value) => after.includes(value))) return undefined;
  const { enum: _a, ...restBefore } = previous;
  const { enum: _b, ...restAfter } = next;
  if (canonicalize(restBefore) !== canonicalize(restAfter)) return undefined;
  const kept = new Set(before);
  return after.filter((value) => !kept.has(value));
}

/** Whether a kinded form field can hold `property`. */
export function kindFieldFits(field: KindFieldNode, property: FieldSchema): boolean {
  switch (field.type) {
    case 'dateInput':
      return property.type === 'string' && property.kind === 'date';
    case 'dateTimeInput':
      return property.type === 'string' && property.kind === 'dateTime';
    case 'textArea':
      return (
        property.type === 'string' &&
        (property.kind === undefined || property.kind === 'longText') &&
        property.enum === undefined &&
        property.const === undefined
      );
    case 'referenceSelect':
      return (
        property.type === 'string' &&
        property.kind === 'reference' &&
        property.entity === field.entity
      );
    default:
      return (
        property.type === 'integer' &&
        property.kind === 'money' &&
        property.currency === field.currency
      );
  }
}

/**
 * Why a query cannot order `collection`'s records by `order`: `unknown_field` when the property
 * does not exist, `field_type_mismatch` when it is not a top-level string, integer, number or
 * boolean; `undefined` when it can.
 */
export function orderProblem(
  collection: CollectionDefinition,
  order: QueryOrder,
): 'unknown_field' | 'field_type_mismatch' | undefined {
  const properties = collection.record.properties;
  const property = Object.hasOwn(properties, order.field) ? properties[order.field] : undefined;
  if (property === undefined) return 'unknown_field';
  return ['string', 'integer', 'number', 'boolean'].includes(property.type)
    ? undefined
    : 'field_type_mismatch';
}
