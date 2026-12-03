/**
 * Records as the feature store returns them, and their stored form (the "envelope"): UTF-8 JSON
 * with the system fields next to the body, never inside it.
 */

import { isJsonObject } from '../json-data.ts';
import type { JsonObject } from '../json-data.ts';

/** A stored record: system fields managed by the SDK plus the validated body in `data`. */
export interface FeatureRecord<T = JsonObject> {
  /** Record id, `^[A-Za-z0-9_-]{1,64}$`. */
  readonly id: string;
  /** Optimistic version: 1 on create, +1 on every update. Pass it back as `expectedVersion`. */
  readonly version: number;
  /** ISO 8601 timestamps. */
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Actor id (from the trusted context) of the last write. */
  readonly updatedBy: string;
  /** Collection schema version the last write was validated against. */
  readonly schemaVersion: number;
  /** The record body. */
  readonly data: T;
}

/** One page of records. */
export interface RecordPage<T = JsonObject> {
  readonly records: readonly FeatureRecord<T>[];
  /** Opaque cursor for the next page; absent on the last page. */
  readonly cursor?: string;
}

/** The stored envelope (everything but the adapter's version). */
interface Envelope {
  readonly id: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly schemaVersion: number;
  readonly data: JsonObject;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** Serializes a record for the adapter. */
export function encodeRecord(record: Envelope): Uint8Array {
  return encoder.encode(
    JSON.stringify({
      id: record.id,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      updatedBy: record.updatedBy,
      schemaVersion: record.schemaVersion,
      data: record.data,
    }),
  );
}

/** Parses a stored record, or returns `undefined` when the bytes are not an envelope for `id`. */
export function decodeRecord(
  bytes: Uint8Array,
  version: number,
  id: string,
): FeatureRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return undefined;
  }
  if (!isJsonObject(parsed)) return undefined;
  const { createdAt, updatedAt, updatedBy, schemaVersion, data } = parsed;
  if (
    parsed['id'] !== id ||
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string' ||
    typeof updatedBy !== 'string' ||
    typeof schemaVersion !== 'number' ||
    !isJsonObject(data)
  ) {
    return undefined;
  }
  return { id, version, createdAt, updatedAt, updatedBy, schemaVersion, data };
}

/** Byte length of a body as stored (UTF-8 JSON), the measure `maxRecordBytes` limits. */
export function bodyBytes(data: JsonObject): number {
  return encoder.encode(JSON.stringify(data)).byteLength;
}
