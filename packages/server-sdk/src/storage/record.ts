/**
 * Records as the feature store returns them, and their stored form (the "envelope"): UTF-8 JSON
 * with the system fields next to the body, never inside it.
 */

import type { FeatureRecord as ProtocolRecord } from '@eachform/protocol';

import { isJsonObject } from '../json-data.ts';
import type { JsonObject } from '../json-data.ts';
import { PATTERNS } from './keys.ts';

/**
 * A stored record: system fields managed by the SDK plus the validated `body`; the protocol
 * `feature-record` shape plus the collection version of the last write.
 */
export interface FeatureRecord<T = JsonObject> {
  /** Record id, `^[A-Za-z0-9_-]{1,64}$`. */
  readonly id: string;
  /** Optimistic version: 1 on create, +1 on every update. Pass it back as `expectedVersion`. */
  readonly version: number;
  /** UTC timestamps as `toISOString` writes them (protocol `timestamp`). */
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Actor id (from the trusted context) of the last write. */
  readonly updatedBy: string;
  /** Collection schema version the last write was validated against. */
  readonly schemaVersion: number;
  /** The record body. */
  readonly body: T;
  /**
   * Opaque tag of the write attempt that produced this version (64 lower-case hex; the submit
   * route stores a digest of the attempt's idempotency key). Never sent to the browser.
   */
  readonly attempt?: string;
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
  readonly body: JsonObject;
  readonly attempt?: string | undefined;
}

/** {@link FeatureRecord.attempt}. */
export const ATTEMPT_PATTERN: RegExp = /^[0-9a-f]{64}$/;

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
      body: record.body,
      ...(record.attempt === undefined ? {} : { attempt: record.attempt }),
    }),
  );
}

/** Protocol `timestamp`: `toISOString` output, so text order is time order. */
const TIMESTAMP =
  /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z$/;

/**
 * Parses a stored record, or returns `undefined` when the bytes are not an envelope for `id`
 * that this SDK wrote: system fields as the protocol `feature-record` requires them (so a record
 * served to the browser is always a valid one) and an object body. The body is not validated
 * against the collection here: it was validated when it was written, and an additive newer
 * version (for example before a rollback) may hold fields the current schema does not know.
 */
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
  const { createdAt, updatedAt, updatedBy, schemaVersion, body, attempt } = parsed;
  if (
    parsed['id'] !== id ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    typeof createdAt !== 'string' ||
    !TIMESTAMP.test(createdAt) ||
    typeof updatedAt !== 'string' ||
    !TIMESTAMP.test(updatedAt) ||
    updatedAt < createdAt ||
    typeof updatedBy !== 'string' ||
    !PATTERNS.actorId.test(updatedBy) ||
    typeof schemaVersion !== 'number' ||
    !Number.isSafeInteger(schemaVersion) ||
    schemaVersion < 1 ||
    !isJsonObject(body) ||
    (attempt !== undefined && (typeof attempt !== 'string' || !ATTEMPT_PATTERN.test(attempt)))
  ) {
    return undefined;
  }
  return {
    id,
    version,
    createdAt,
    updatedAt,
    updatedBy,
    schemaVersion,
    body,
    ...(attempt === undefined ? {} : { attempt }),
  };
}

/** The record as the protocol's `feature-record` (what a slot response binds). */
export function protocolRecord(record: FeatureRecord): ProtocolRecord {
  const { id, version, createdAt, updatedAt, updatedBy, body } = record;
  return { id, version, createdAt, updatedAt, updatedBy, body };
}
