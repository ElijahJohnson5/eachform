// Checks between two documents, which no single document's validation can express. Mirrors
// crates/protocol/src/compat.rs; both assert protocol/fixtures/compatibility/*.json.
//
// Every check returns all issues it finds, in a fixed order, so both languages report the same
// list for the same input. An empty list means compatible. Run them only on documents that
// passed validation.

import { canonicalize } from './canonical.ts';
import type { CollectionDefinition, FeatureStorage } from './generated/types.ts';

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
  | 'max_record_bytes_decreased';

/** One incompatibility and where it is. */
export interface Issue {
  readonly code: IssueCode;
  /** Where: `<collection>` or `<collection>.<field>`. */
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
 *   identical schema, `required` is unchanged, every previous index is kept, a new index names
 *   a new property, and `maxRecordBytes` does not decrease. New optional properties, new
 *   indexes on them, descriptions and `maxRecordsPerTenant` may change freely.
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
      issues.push({ code: 'property_changed', at: at(field) });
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
