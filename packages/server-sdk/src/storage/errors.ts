/**
 * Errors of the feature store. Messages and `details` never contain record values, so they are
 * safe to log; the browser should only see `code` (and, for conflicts, the current record the
 * caller is allowed to read anyway).
 */

import type { FeatureRecord } from './record.ts';

/**
 * - `invalid_declaration`: the feature's storage declaration is malformed (a feature bug)
 * - `incompatible_schema`: a collection's new version is not an additive change of the stored
 *   one, its indexes changed, or the same version arrived with a different schema
 * - `collection_not_declared`: the feature does not declare the collection
 * - `collection_not_granted`: the installation does not grant the collection
 * - `invalid_context`: the trusted context has no valid tenant or actor id
 * - `invalid_id`: a record id does not match `^[A-Za-z0-9_-]{1,64}$`
 * - `invalid_record`: the record body is not JSON or fails the collection schema (`details`)
 * - `record_too_large`: the record body exceeds the collection's `maxRecordBytes`
 * - `invalid_query`: a page size, cursor, index field or index value is invalid
 * - `conflict`: the optimistic version did not match (or the record already exists / does not
 *   exist); `current` holds the record as it is now
 * - `record_limit`: the tenant holds `maxRecordsPerTenant` records in the collection already
 * - `busy`: too many concurrent writers on the same tenant collection; retry
 * - `corrupt_record`: a stored value is not a record this SDK wrote (fails closed)
 */
export type StorageErrorCode =
  | 'invalid_declaration'
  | 'incompatible_schema'
  | 'collection_not_declared'
  | 'collection_not_granted'
  | 'invalid_context'
  | 'invalid_id'
  | 'invalid_record'
  | 'record_too_large'
  | 'invalid_query'
  | 'conflict'
  | 'record_limit'
  | 'busy'
  | 'corrupt_record';

/** Suggested HTTP status per code, for the routes that surface storage errors. */
const STATUS: Readonly<Record<StorageErrorCode, number>> = {
  invalid_declaration: 500,
  incompatible_schema: 500,
  collection_not_declared: 403,
  collection_not_granted: 403,
  invalid_context: 401,
  invalid_id: 400,
  invalid_record: 422,
  record_too_large: 413,
  invalid_query: 400,
  conflict: 409,
  record_limit: 409,
  busy: 503,
  corrupt_record: 500,
};

/** A feature store operation failed. Nothing was written. */
export class StorageError extends Error {
  readonly code: StorageErrorCode;
  /** Suggested HTTP status. */
  readonly status: number;
  /** Schema error strings (`/path message`) for `invalid_record`; never values. */
  readonly details: readonly string[];

  constructor(code: StorageErrorCode, message: string, details: readonly string[] = []) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.status = STATUS[code];
    this.details = details;
  }
}

/** An optimistic-version conflict. `current` is the record now, or `null` if there is none. */
export class StorageConflictError extends StorageError {
  readonly current: FeatureRecord | null;

  constructor(message: string, current: FeatureRecord | null) {
    super('conflict', message);
    this.name = 'StorageConflictError';
    this.current = current;
  }
}
