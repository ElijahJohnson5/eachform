// Checks between two documents, which no single document's validation can express. Mirrors
// crates/protocol/src/compat.rs; both assert protocol/fixtures/compatibility/*.json.
//
// Every check returns all issues it finds, in a fixed order, so both languages report the same
// list for the same input. An empty list means compatible. Run them only on documents that
// passed validation.

import { canonicalize } from './canonical.ts';
import { checkBoards } from './compat-board.ts';
import { addedChoices, isKindField, kindFieldFits, orderProblem } from './field-kinds.ts';
import type { KindFieldNode } from './field-kinds.ts';
import type {
  CheckboxNode,
  CollectionDefinition,
  FeatureStorage,
  FieldSchema,
  FormNode,
  Measure,
  NumberInputNode,
  SelectNode,
  TextInputNode,
  UiNode,
  UiTree,
} from './generated/types.ts';

/** Why two documents are not compatible (same codes as the Rust `IssueCode`). */
export type IssueCode =
  | 'collection_removed'
  | 'version_decreased'
  | 'same_version_changed'
  | 'property_removed'
  | 'property_changed'
  | 'required_added'
  | 'required_removed'
  | 'index_removed'
  | 'index_on_existing_field'
  | 'max_record_bytes_decreased'
  | 'access_changed'
  | 'unknown_collection'
  | 'unknown_field'
  | 'field_type_mismatch'
  | 'option_not_allowed'
  | 'required_field_missing'
  | 'not_indexed'
  | 'access_required'
  | 'anchor_field'
  | 'anchor_missing';

/** One incompatibility and where it is. */
export interface Issue {
  readonly code: IssueCode;
  /**
   * Where. Storage checks: `<collection>` or `<collection>.<field>`. Tree checks: `data.<key>`,
   * `form.<id>` or `form.<id>.<field>`.
   */
  readonly at: string;
}

/** Whether two values have the same RFC 8785 canonical form. */
function same(a: unknown, b: unknown): boolean {
  return canonicalize(a) === canonicalize(b);
}

/** Sorted by UTF-16 code units, which equals Rust's byte order for the ASCII names used here. */
const sorted = (values: Iterable<string>): string[] => [...values].toSorted();

/** Members of `a` that are not in `b`, sorted. */
function difference(a: readonly string[], b: readonly string[]): string[] {
  const other = new Set(b);
  return sorted(new Set(a.filter((value) => !other.has(value))));
}

/**
 * Checks that `next` may replace `previous` for the collection `name` while records written
 * under `previous` stay valid and indexed.
 *
 * - A lower version is `version_decreased` (nothing else is compared).
 * - The same version must be the same definition (canonical JSON), else `same_version_changed`.
 * - A higher version must be additive: every previous property is kept with a canonically
 *   identical schema (or a string `enum` that only gains values, ADR-0035), `required` is unchanged, every previous index is kept, a new index names
 *   a new property, and `maxRecordBytes` does not decrease. New optional properties, new
 *   indexes on them, descriptions and `maxRecordsPerTenant` may change freely. `access` (the
 *   page access class and anchor, ADR-0016) never changes: `access_changed`.
 */
export function checkCollectionCompatibility(
  name: string,
  previous: CollectionDefinition,
  next: CollectionDefinition,
): Issue[] {
  if (next.version < previous.version) return [{ code: 'version_decreased', at: name }];
  if (next.version === previous.version) {
    return same(previous, next) ? [] : [{ code: 'same_version_changed', at: name }];
  }
  const issues: Issue[] = [];
  const at = (field: string): string => `${name}.${field}`;
  const before = previous.record.properties;
  const after = next.record.properties;
  for (const field of sorted(Object.keys(before))) {
    if (!Object.hasOwn(after, field)) {
      issues.push({ code: 'property_removed', at: at(field) });
    } else if (!same(before[field], after[field])) {
      const previousField = before[field];
      const nextField = after[field];
      const widened =
        previousField !== undefined &&
        nextField !== undefined &&
        addedChoices(previousField, nextField) !== undefined;
      if (!widened) issues.push({ code: 'property_changed', at: at(field) });
    }
  }
  const previousRequired = previous.record.required ?? [];
  const nextRequired = next.record.required ?? [];
  for (const field of difference(nextRequired, previousRequired)) {
    issues.push({ code: 'required_added', at: at(field) });
  }
  for (const field of difference(previousRequired, nextRequired)) {
    issues.push({ code: 'required_removed', at: at(field) });
  }
  for (const field of difference(previous.indexes, next.indexes)) {
    issues.push({ code: 'index_removed', at: at(field) });
  }
  for (const field of difference(next.indexes, previous.indexes)) {
    if (Object.hasOwn(before, field))
      issues.push({ code: 'index_on_existing_field', at: at(field) });
  }
  if (next.maxRecordBytes < previous.maxRecordBytes) {
    issues.push({ code: 'max_record_bytes_decreased', at: name });
  }
  if (!same(previous.access ?? null, next.access ?? null)) {
    issues.push({ code: 'access_changed', at: name });
  }
  return issues;
}

/**
 * Checks a feature's next storage against its previous one: no collection is removed and every
 * kept collection passes {@link checkCollectionCompatibility}. New collections are allowed.
 * Collections are compared in name order.
 */
export function checkStorageCompatibility(previous: FeatureStorage, next: FeatureStorage): Issue[] {
  const issues: Issue[] = [];
  for (const name of sorted(Object.keys(previous.collections))) {
    const collection = previous.collections[name];
    const nextCollection = next.collections[name];
    if (collection === undefined) continue;
    if (nextCollection === undefined || !Object.hasOwn(next.collections, name)) {
      issues.push({ code: 'collection_removed', at: name });
    } else {
      issues.push(...checkCollectionCompatibility(name, collection, nextCollection));
    }
  }
  return issues;
}

type FieldNode = CheckboxNode | TextInputNode | NumberInputNode | SelectNode | KindFieldNode;

/** The fields among `nodes` and their descendants, in document order. */
function collectFields(nodes: readonly UiNode[], out: FieldNode[]): void {
  for (const node of nodes) {
    switch (node.type) {
      case 'checkbox':
      case 'input':
      case 'select':
      case 'dateInput':
      case 'dateTimeInput':
      case 'moneyInput':
      case 'textArea':
      case 'referenceSelect':
        out.push(node);
        break;
      case 'stack':
      case 'form':
        collectFields(node.children, out);
        break;
      case 'when':
        collectFields(node.else === undefined ? [node.then] : [node.then, node.else], out);
        break;
      case 'list':
        collectFields([node.item], out);
        break;
      default:
        break;
    }
  }
}

/** The forms in a tree, in document order. */
function collectForms(node: UiNode, out: FormNode[]): void {
  switch (node.type) {
    case 'form':
      out.push(node);
      break;
    case 'stack':
      for (const child of node.children) collectForms(child, out);
      break;
    case 'when':
      collectForms(node.then, out);
      if (node.else !== undefined) collectForms(node.else, out);
      break;
    case 'list':
      collectForms(node.item, out);
      break;
    default:
      break;
  }
}

/** Whether `field` can hold values of `property`; records `option_not_allowed` for a select. */
function fieldFits(field: FieldNode, property: FieldSchema, at: string, issues: Issue[]): boolean {
  if (isKindField(field)) return kindFieldFits(field, property);
  if (field.type === 'checkbox') return property.type === 'boolean';
  if (field.type === 'input' && field.inputType === 'text') return property.type === 'string';
  if (field.type === 'input') return property.type === 'number' || property.type === 'integer';
  if (property.type !== 'string') return false;
  const allowed = property.enum;
  const constant = property.const;
  const ok = field.options.every(
    (option) =>
      (allowed === undefined || allowed.includes(option.value)) &&
      (constant === undefined || constant === option.value),
  );
  if (!ok) issues.push({ code: 'option_not_allowed', at });
  return true;
}

/**
 * A form's transition steps against the collection of the record source they move, at
 * `form.<id>.<step>`: the collection is declared (`unknown_collection`) with an `access` class
 * (`access_required`); the field is a property (`unknown_field`) of type `string`
 * (`field_type_mismatch`) that is not the anchor (`anchor_field`) and whose `enum`/`const` allow
 * every `from` and the `to` value (`option_not_allowed`).
 */
function checkTransitions(
  tree: UiTree,
  form: FormNode,
  declared: (name: string) => CollectionDefinition | undefined,
  issues: Issue[],
): void {
  for (const step of form.submit.steps ?? []) {
    if (!('transition' in step)) continue;
    const at = `form.${form.id}.${step.id}`;
    const { record, field, from, to } = step.transition;
    const source = Object.hasOwn(tree.data, record) ? tree.data[record] : undefined;
    if (source === undefined || !('record' in source)) continue;
    const collection = declared(source.record.collection);
    if (collection === undefined) {
      issues.push({ code: 'unknown_collection', at });
      continue;
    }
    if (collection.access === undefined) issues.push({ code: 'access_required', at });
    const properties = collection.record.properties;
    const property = Object.hasOwn(properties, field) ? properties[field] : undefined;
    if (property === undefined) {
      issues.push({ code: 'unknown_field', at });
    } else if (property.type !== 'string') {
      issues.push({ code: 'field_type_mismatch', at });
    } else if (field === collection.access?.anchor) {
      issues.push({ code: 'anchor_field', at });
    } else if (
      ![...from, to].every(
        (value) =>
          (property.enum === undefined || property.enum.includes(value)) &&
          (property.const === undefined || property.const === value),
      )
    ) {
      issues.push({ code: 'option_not_allowed', at });
    }
  }
}

/**
 * One aggregate measure against its collection (ADR-0036): `where` and `groupBy` on indexes
 * (`not_indexed`), a summed `field` declared (`unknown_field`) and numeric
 * (`field_type_mismatch`).
 */
function checkMeasure(
  collection: CollectionDefinition,
  at: string,
  measure: Measure,
  issues: Issue[],
): void {
  const fields = [...sorted(Object.keys(measure.where ?? {}))];
  if (measure.groupBy !== undefined) fields.push(measure.groupBy);
  for (const field of fields) {
    if (!collection.indexes.includes(field))
      issues.push({ code: 'not_indexed', at: `${at}.${field}` });
  }
  if (measure.field !== undefined) {
    const properties = collection.record.properties;
    const property = Object.hasOwn(properties, measure.field)
      ? properties[measure.field]
      : undefined;
    if (property === undefined) {
      issues.push({ code: 'unknown_field', at: `${at}.${measure.field}` });
    } else if (property.type !== 'integer' && property.type !== 'number') {
      issues.push({ code: 'field_type_mismatch', at: `${at}.${measure.field}` });
    }
  }
}

/**
 * Checks a UI tree against the storage of its feature (both documents valid):
 *
 * - every record source names a declared collection (`unknown_collection` at `data.<key>`, in
 *   key order); every query names a declared collection (`unknown_collection`) with an `access`
 *   class (`access_required`), and each `where` field, in name order, is one of its indexes
 *   (`not_indexed` at `data.<key>.<field>`);
 * - for every form with `saveRecord` or `createRecord`, in document order: the collection is
 *   declared (`unknown_collection` at `form.<id>`), and for `createRecord` it has an `access`
 *   class (`access_required`); each field, in document order, names a property
 *   (`unknown_field`) whose type it can hold (`field_type_mismatch`): a checkbox a `boolean`, a
 *   text input a `string`, a number input a `number` or `integer`, a select a `string` whose
 *   `enum`/`const` allow every option (`option_not_allowed`), and is not the collection's
 *   anchor (`anchor_field`); a `createRecord` `set` field, in name order, names a property
 *   (`unknown_field`), and the anchor is one of them (`anchor_missing` at `form.<id>`); then
 *   every required property, in name order, has a field or (create) a `set` value
 *   (`required_field_missing`). A `saveRecord` on a collection with `access` updates an existing
 *   record (its other properties are kept), so it need not cover the required ones. Fields are
 *   at `form.<id>.<field>`.
 *
 * Then every board's field ({@link checkBoards}, ADR-0037).
 *
 * Forms without `saveRecord` or `createRecord` are not compared: their values only feed
 * `thenAction` or action steps. A form's transition steps are checked first
 * ({@link checkTransitions}).
 */
export function checkTreeStorage(tree: UiTree, storage: FeatureStorage): Issue[] {
  const issues: Issue[] = [];
  const declared = (name: string): CollectionDefinition | undefined =>
    Object.hasOwn(storage.collections, name) ? storage.collections[name] : undefined;
  for (const key of sorted(Object.keys(tree.data))) {
    const source = tree.data[key];
    if (source === undefined) continue;
    if ('record' in source) {
      if (declared(source.record.collection) === undefined) {
        issues.push({ code: 'unknown_collection', at: `data.${key}` });
      }
    } else if ('query' in source) {
      const collection = declared(source.query.collection);
      if (collection === undefined) {
        issues.push({ code: 'unknown_collection', at: `data.${key}` });
        continue;
      }
      if (collection.access === undefined) {
        issues.push({ code: 'access_required', at: `data.${key}` });
      }
      for (const field of sorted(Object.keys(source.query.where ?? {}))) {
        if (!collection.indexes.includes(field)) {
          issues.push({ code: 'not_indexed', at: `data.${key}.${field}` });
        }
      }
      const order = source.query.orderBy;
      const problem = order === undefined ? undefined : orderProblem(collection, order);
      if (problem !== undefined) issues.push({ code: problem, at: `data.${key}.orderBy` });
      const aggregate = source.query.aggregate ?? {};
      for (const name of sorted(Object.keys(aggregate))) {
        const measure = aggregate[name];
        if (measure) checkMeasure(collection, `data.${key}.aggregate.${name}`, measure, issues);
      }
    }
  }
  const forms: FormNode[] = [];
  collectForms(tree.root, forms);
  for (const form of forms) {
    checkTransitions(tree, form, declared, issues);
    const { saveRecord, createRecord } = form.submit;
    const target = saveRecord ?? createRecord;
    if (target === undefined) continue;
    const collection = declared(target.collection);
    if (collection === undefined) {
      issues.push({ code: 'unknown_collection', at: `form.${form.id}` });
      continue;
    }
    const anchor = collection.access?.anchor;
    if (createRecord !== undefined && anchor === undefined) {
      issues.push({ code: 'access_required', at: `form.${form.id}` });
    }
    const properties = collection.record.properties;
    const fields: FieldNode[] = [];
    collectFields(form.children, fields);
    for (const field of fields) {
      const at = `form.${form.id}.${field.name}`;
      const property = Object.hasOwn(properties, field.name) ? properties[field.name] : undefined;
      if (property === undefined) {
        issues.push({ code: 'unknown_field', at });
      } else if (!fieldFits(field, property, at, issues)) {
        issues.push({ code: 'field_type_mismatch', at });
      } else if (field.name === anchor) {
        issues.push({ code: 'anchor_field', at });
      }
    }
    const names = new Set(fields.map((field) => field.name));
    if (createRecord !== undefined) {
      const set = sorted(Object.keys(createRecord.set ?? {}));
      for (const field of set) {
        if (!Object.hasOwn(properties, field)) {
          issues.push({ code: 'unknown_field', at: `form.${form.id}.${field}` });
        }
        names.add(field);
      }
      if (anchor !== undefined && !set.includes(anchor)) {
        issues.push({ code: 'anchor_missing', at: `form.${form.id}` });
      }
    } else if (anchor !== undefined) {
      continue;
    }
    for (const property of sorted(new Set(collection.record.required ?? []))) {
      if (!names.has(property)) {
        issues.push({ code: 'required_field_missing', at: `form.${form.id}.${property}` });
      }
    }
  }
  checkBoards(tree, declared, issues);
  return issues;
}
