/**
 * The small internal ports the action path and the browser routes use for storage: feature
 * records (get, compare-and-set put) and action idempotency entries. They are implemented here
 * directly on the draft {@link StorageAdapter} (phase2-shared-contracts.md §2), with the draft's
 * key layout.
 *
 * **Merge note (P2-S):** P2-S owns the storage layer (`src/storage/**`: key building and
 * escaping, schema validation, index maintenance, grants, additive schema checks). At the merge,
 * `adapterRecordPort` becomes a thin wrapper over P2-S's record store, so record writes maintain
 * declared indexes, which this stand-in does not, and `adapterIdempotencyPort` keeps using the
 * adapter (or P2-S's equivalent). Nothing outside this file touches keys or bytes.
 */

import { canonicalBytes } from '@adaptive/protocol';

import { isJsonObject } from './json-data.ts';
import type { JsonObject, JsonValue } from './json-data.ts';
import type { StorageAdapter } from './phase2-draft.ts';

/** Who owns a record: always from trusted values (configuration, `resolveContext`, runtime). */
export interface RecordScope {
  readonly appId: string;
  readonly environment: string;
  /** From `resolveContext`, never from the browser. */
  readonly tenantId: string;
  /** The panel's feature from the authenticated runtime resolution. */
  readonly feature: string;
}

/** A stored record: the body plus the system fields the SDK manages (draft §1). */
export interface StoredRecord {
  readonly id: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Actor id of the last writer. */
  readonly updatedBy: string;
  readonly value: JsonObject;
}

export type PutResult =
  | { readonly ok: true; readonly record: StoredRecord }
  /** `current` is the record as it is now (`null`: it does not exist). */
  | { readonly ok: false; readonly current: StoredRecord | null };

export interface RecordPort {
  get(scope: RecordScope, collection: string, id: string): Promise<StoredRecord | null>;
  /** Compare-and-set: `expectedVersion: null` means "must not exist yet". */
  put(
    scope: RecordScope,
    collection: string,
    id: string,
    value: JsonObject,
    expectedVersion: number | null,
    actorId: string,
  ): Promise<PutResult>;
}

/** Whose idempotency entry: (app, env, tenant, action, key). */
export interface IdempotencyScope {
  readonly appId: string;
  readonly environment: string;
  readonly tenantId: string;
  readonly action: string;
  readonly key: string;
}

/** An idempotency entry as stored (JSON). */
export interface IdempotencyEntry {
  readonly state: 'pending' | 'completed';
  readonly actorId: string;
  readonly inputDigest: string;
  /** Unix ms; a pending entry is a lease, a completed one is kept for 24 h. */
  readonly expiresAt: number;
  readonly output?: JsonValue;
}

export type ClaimResult =
  | { readonly state: 'claimed'; readonly version: number }
  | { readonly state: 'existing'; readonly entry: IdempotencyEntry };

export interface IdempotencyPort {
  /**
   * Returns the live entry for `scope`, or claims the key with `pending` (compare-and-set, so of
   * two concurrent callers exactly one claims it). An expired entry counts as absent.
   */
  claim(scope: IdempotencyScope, pending: IdempotencyEntry, now: number): Promise<ClaimResult>;
  /** Replaces the claimed entry (version from {@link claim}); `false` if it changed meanwhile. */
  complete(scope: IdempotencyScope, version: number, entry: IdempotencyEntry): Promise<boolean>;
  /** Deletes the claimed entry so the key can be used again (a definite failure). */
  release(scope: IdempotencyScope, version: number): Promise<void>;
}

// --- Keys ---------------------------------------------------------------------------------------

const MAX_SEGMENT = 384;

/** One escaped, length-checked key segment. `/` and `%` never appear raw. */
function segment(value: string): string {
  if (value.length === 0) throw new TypeError('empty storage key segment');
  const escaped = encodeURIComponent(value).replaceAll('.', '%2E').replaceAll('*', '%2A');
  if (escaped.length > MAX_SEGMENT) throw new TypeError('storage key segment too long');
  return escaped;
}

/** `adaptive/v1/<appId>/<env>/<tenantId>/<feature>/<collection>/r/<recordId>` (draft §2). */
export function recordKey(scope: RecordScope, collection: string, id: string): string {
  return [
    'adaptive/v1',
    segment(scope.appId),
    segment(scope.environment),
    segment(scope.tenantId),
    segment(scope.feature),
    segment(collection),
    'r',
    segment(id),
  ].join('/');
}

/**
 * `adaptive/v1/<appId>/<env>/<tenantId>/~actions/<action>/<key>`: `~actions` can never be a
 * feature id (kebab-case), so idempotency entries never collide with feature records.
 */
export function idempotencyKey(scope: IdempotencyScope): string {
  return [
    'adaptive/v1',
    segment(scope.appId),
    segment(scope.environment),
    segment(scope.tenantId),
    '~actions',
    segment(scope.action),
    segment(scope.key),
  ].join('/');
}

// --- Encoding -----------------------------------------------------------------------------------

const decoder = new TextDecoder('utf-8', { fatal: true });

function decode(bytes: Uint8Array): unknown {
  return JSON.parse(decoder.decode(bytes));
}

/** Thrown when stored bytes are not what the SDK wrote (corruption or a foreign writer). */
export class StoredValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoredValueError';
  }
}

interface RecordEnvelope {
  readonly value: JsonObject;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

function decodeRecord(id: string, bytes: Uint8Array, version: number): StoredRecord {
  const envelope = decode(bytes);
  if (
    !isJsonObject(envelope) ||
    !isJsonObject(envelope['value']) ||
    typeof envelope['createdAt'] !== 'string' ||
    typeof envelope['updatedAt'] !== 'string' ||
    typeof envelope['updatedBy'] !== 'string'
  ) {
    throw new StoredValueError('stored record is malformed');
  }
  return {
    id,
    version,
    createdAt: envelope['createdAt'],
    updatedAt: envelope['updatedAt'],
    updatedBy: envelope['updatedBy'],
    value: envelope['value'],
  };
}

function decodeEntry(bytes: Uint8Array): IdempotencyEntry {
  const entry = decode(bytes);
  if (
    !isJsonObject(entry) ||
    (entry['state'] !== 'pending' && entry['state'] !== 'completed') ||
    typeof entry['actorId'] !== 'string' ||
    typeof entry['inputDigest'] !== 'string' ||
    typeof entry['expiresAt'] !== 'number'
  ) {
    throw new StoredValueError('stored idempotency entry is malformed');
  }
  return {
    state: entry['state'],
    actorId: entry['actorId'],
    inputDigest: entry['inputDigest'],
    expiresAt: entry['expiresAt'],
    ...(entry['output'] === undefined ? {} : { output: entry['output'] }),
  };
}

// --- Adapter-backed ports -----------------------------------------------------------------------

export function adapterRecordPort(
  adapter: StorageAdapter,
  now: () => Date = () => new Date(),
): RecordPort {
  const port: RecordPort = {
    async get(scope, collection, id) {
      const stored = await adapter.get(recordKey(scope, collection, id));
      return stored ? decodeRecord(id, stored.value, stored.version) : null;
    },
    async put(scope, collection, id, value, expectedVersion, actorId) {
      const key = recordKey(scope, collection, id);
      const at = now().toISOString();
      // createdAt survives updates: read it under the same version the write is checked against.
      let createdAt = at;
      if (expectedVersion !== null) {
        const existing = await adapter.get(key);
        if (!existing || existing.version !== expectedVersion) {
          return {
            ok: false,
            current: existing ? decodeRecord(id, existing.value, existing.version) : null,
          };
        }
        createdAt = decodeRecord(id, existing.value, existing.version).createdAt;
      }
      const envelope: RecordEnvelope = { value, createdAt, updatedAt: at, updatedBy: actorId };
      const result = await adapter.commit([
        { key, value: canonicalBytes(envelope), expectedVersion },
      ]);
      if (!result.ok) return { ok: false, current: await port.get(scope, collection, id) };
      const version = result.versions[0];
      if (version === undefined) throw new StoredValueError('adapter returned no version');
      return {
        ok: true,
        record: { id, version, createdAt, updatedAt: at, updatedBy: actorId, value },
      };
    },
  };
  return port;
}

/** Attempts to claim a key before giving up (each lost race re-reads the winner's entry). */
const CLAIM_ATTEMPTS = 3;

export function adapterIdempotencyPort(adapter: StorageAdapter): IdempotencyPort {
  return {
    async claim(scope, pending, now) {
      const key = idempotencyKey(scope);
      for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
        // oxlint-disable-next-line no-await-in-loop -- each retry re-reads the winner's entry
        const stored = await adapter.get(key);
        let expectedVersion: number | null = null;
        if (stored) {
          const entry = decodeEntry(stored.value);
          if (entry.expiresAt > now) return { state: 'existing', entry };
          expectedVersion = stored.version; // expired: take it over
        }
        // oxlint-disable-next-line no-await-in-loop -- see above
        const result = await adapter.commit([
          { key, value: canonicalBytes(pending), expectedVersion },
        ]);
        if (result.ok) {
          const version = result.versions[0];
          if (version === undefined) throw new StoredValueError('adapter returned no version');
          return { state: 'claimed', version };
        }
      }
      throw new StoredValueError('idempotency key is contended');
    },
    async complete(scope, version, entry) {
      const result = await adapter.commit([
        { key: idempotencyKey(scope), value: canonicalBytes(entry), expectedVersion: version },
      ]);
      return result.ok;
    },
    async release(scope, version) {
      await adapter.commit([{ key: idempotencyKey(scope), value: null, expectedVersion: version }]);
    },
  };
}
