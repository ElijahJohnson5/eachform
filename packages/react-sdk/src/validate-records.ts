// Feature records and query results as they are bound into panel data.

import { LIMITS, OPAQUE_ID_PATTERN, RECORD_ID_PATTERN, TIMESTAMP_PATTERN } from './protocol.ts';
import type { JsonObject } from './protocol.ts';
import { Invalid, bounded, isJsonObject, keys, object, patterned } from './validate-primitives.ts';
import { serializedBytes } from './validate-tree.ts';

/** A safe integer of at least `min`. */
export function safeInteger(value: unknown, path: string, min: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > LIMITS.maxSafeInteger
  ) {
    throw new Invalid('bad_number', path, `must be an integer from ${min} to 2^53 - 1`);
  }
  return value;
}

/**
 * A `feature-record`: `{ id, version, createdAt, updatedAt, updatedBy, body }`, closed, with
 * `updatedAt` not before `createdAt` and a body of at most 64 KiB canonical JSON.
 */
export function featureRecord(value: unknown, path: string): JsonObject {
  const raw = object(value, path, 'record');
  keys(raw, path, ['id', 'version', 'createdAt', 'updatedAt', 'updatedBy', 'body'], []);
  patterned(raw['id'], `${path}/id`, RECORD_ID_PATTERN, LIMITS.maxRecordIdLength);
  safeInteger(raw['version'], `${path}/version`, 1);
  const created = patterned(raw['createdAt'], `${path}/createdAt`, TIMESTAMP_PATTERN, 24);
  const updated = patterned(raw['updatedAt'], `${path}/updatedAt`, TIMESTAMP_PATTERN, 24);
  if (updated < created) {
    throw new Invalid('bad_string', `${path}/updatedAt`, 'updatedAt is before createdAt');
  }
  patterned(raw['updatedBy'], `${path}/updatedBy`, OPAQUE_ID_PATTERN, LIMITS.maxOpaqueIdLength);
  if (!isJsonObject(raw['body'])) {
    throw new Invalid('bad_type', `${path}/body`, 'body must be a JSON object');
  }
  if (serializedBytes(raw['body']) > LIMITS.maxRecordBodyBytes) {
    throw new Invalid('too_large', `${path}/body`, 'record bodies are at most 64 KiB');
  }
  if (!isJsonObject(raw)) throw new Invalid('bad_type', path, 'record must be JSON');
  return raw;
}

/** A query's result: exactly `{ items, truncated }`, at most 50 valid `feature-record`s. */
export function queryResult(value: unknown, path: string): JsonObject {
  const raw = object(value, path, 'query result');
  keys(raw, path, ['items', 'truncated'], []);
  const items = bounded(raw['items'], `${path}/items`, 'items', LIMITS.maxQueryLimit).map(
    (item, index) => featureRecord(item, `${path}/items/${index}`),
  );
  const truncated = raw['truncated'];
  if (typeof truncated !== 'boolean') {
    throw new Invalid('bad_type', `${path}/truncated`, 'truncated must be a boolean');
  }
  return { items, truncated };
}
