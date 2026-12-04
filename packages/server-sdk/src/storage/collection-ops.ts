/* oxlint-disable no-await-in-loop -- retry loops: each attempt re-reads what the previous
   one found changed, so attempts cannot run in parallel. */

// Record operations on one tenant's collection, with their retry, cursor, index value and
// expected version helpers.

import { isJsonObject } from '../json-data.ts';
import type { JsonObject } from '../json-data.ts';
import type { EachformLogger } from '../logger.ts';
import type { CommitOp, StorageAdapter } from './adapter.ts';
import { encodeJson, encoder, parseJson } from './collection-schema.ts';
import type { ResolvedCollection } from './collection-schema.ts';
import { StorageConflictError, StorageError } from './errors.ts';
import { isRecordId } from './keys.ts';
import type { CollectionKeys } from './keys.ts';
import { decodeRecord, encodeRecord } from './record.ts';
import type { FeatureRecord, RecordPage } from './record.ts';

/** Attempts for internal contention (the tenant's record count, index entries) before `busy`. */
export const MAX_ATTEMPTS = 20;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Random backoff that grows with the attempt, at most 50 ms. */
export function backoff(attempt: number): Promise<void> {
  return sleep(Math.random() * Math.min(2 ** attempt, 50));
}

/** Cursors are the last record id, base64url-encoded so callers treat them as opaque. */
export function encodeCursor(id: string): string {
  return Buffer.from(id, 'utf8').toString('base64url');
}

/** The value a record contributes to an index on `field`, or `undefined` for none. */
function indexValueOf(data: JsonObject, field: string): string | number | boolean | undefined {
  const value = data[field];
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? value
    : undefined;
}

export function expectedVersion(value: unknown, allowNull: true): number | null;
export function expectedVersion(value: unknown, allowNull: false): number;
export function expectedVersion(value: unknown, allowNull: boolean): number | null {
  if (value === null && allowNull) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value;
  throw new StorageError(
    'invalid_query',
    allowNull
      ? 'expectedVersion must be null or an integer ≥ 1'
      : 'expectedVersion must be an integer ≥ 1',
  );
}

function parseCount(bytes: Uint8Array): number | undefined {
  const value = parseJson(bytes);
  if (!isJsonObject(value)) return undefined;
  const count = value['count'];
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

/** Record operations on one tenant's collection, after validation. */
export class CollectionOps {
  readonly #adapter: StorageAdapter;
  readonly #keys: CollectionKeys;
  readonly #actorId: string;
  readonly #now: () => Date;
  readonly #logger: Required<EachformLogger>;
  readonly #feature: string;

  constructor(
    adapter: StorageAdapter,
    keys: CollectionKeys,
    actorId: string,
    now: () => Date,
    logger: Required<EachformLogger>,
    feature: string,
  ) {
    this.#adapter = adapter;
    this.#keys = keys;
    this.#actorId = actorId;
    this.#now = now;
    this.#logger = logger;
    this.#feature = feature;
  }

  #decode(bytes: Uint8Array, version: number, id: string): FeatureRecord {
    const record = decodeRecord(bytes, version, id);
    if (!record) {
      this.#logger.error('eachform.storage.corrupt_record', { feature: this.#feature });
      throw new StorageError('corrupt_record', 'a stored record is not readable');
    }
    return record;
  }

  async get(id: string): Promise<FeatureRecord | null> {
    const entry = await this.#adapter.get(this.#keys.record(id));
    return entry ? this.#decode(entry.value, entry.version, id) : null;
  }

  async list(limit: number, after: string | undefined): Promise<RecordPage> {
    const prefix = this.#keys.records;
    const page = await this.#adapter.scan(prefix, {
      limit,
      after: after === undefined ? undefined : this.#keys.record(after),
    });
    const records = page.items.map((item) => {
      const id = this.#idFromKey(item.key, prefix);
      return this.#decode(item.value, item.version, id);
    });
    const last = records.at(-1);
    return page.next !== undefined && last
      ? { records, cursor: encodeCursor(last.id) }
      : { records };
  }

  async findBy(
    field: string,
    value: string | number | boolean,
    limit: number,
    after: string | undefined,
  ): Promise<RecordPage> {
    const prefix = this.#keys.indexPrefix(field, value);
    const page = await this.#adapter.scan(prefix, {
      limit,
      after: after === undefined ? undefined : this.#keys.indexEntry(field, value, after),
    });
    const ids = page.items.map((item) => this.#idFromKey(item.key, prefix));
    const found = await Promise.all(ids.map((id) => this.get(id)));
    // Index and record change in one commit, but a record may change between the scan and the
    // reads (and long strings are indexed by hash): keep only records that match now.
    const records = found.filter(
      (record): record is FeatureRecord => record !== null && record.body[field] === value,
    );
    const lastId = ids.at(-1);
    return page.next !== undefined && lastId !== undefined
      ? { records, cursor: encodeCursor(lastId) }
      : { records };
  }

  #idFromKey(key: string, prefix: string): string {
    // Record ids use only [A-Za-z0-9_-], which escaping leaves unchanged.
    const id = key.startsWith(prefix) ? key.slice(prefix.length) : '';
    if (!isRecordId(id)) {
      this.#logger.error('eachform.storage.corrupt_record', { feature: this.#feature });
      throw new StorageError('corrupt_record', 'the adapter returned a key outside the scan');
    }
    return id;
  }

  /** Ops that move the index entries of record `id` from `before` to `after`. */
  async #indexOps(
    collection: ResolvedCollection,
    id: string,
    before: JsonObject | undefined,
    after: JsonObject,
  ): Promise<CommitOp[]> {
    const ops: CommitOp[] = [];
    const marker = encoder.encode(id);
    for (const field of collection.definition.indexes) {
      const oldValue = before === undefined ? undefined : indexValueOf(before, field);
      const newValue = indexValueOf(after, field);
      const oldKey =
        oldValue === undefined ? undefined : this.#keys.indexEntry(field, oldValue, id);
      const newKey =
        newValue === undefined ? undefined : this.#keys.indexEntry(field, newValue, id);
      if (oldKey === newKey) continue;
      if (oldKey !== undefined) {
        const current = await this.#adapter.get(oldKey);
        if (current) ops.push({ key: oldKey, value: null, expectedVersion: current.version });
      }
      if (newKey !== undefined) {
        const current = await this.#adapter.get(newKey);
        ops.push({ key: newKey, value: marker, expectedVersion: current?.version ?? null });
      }
    }
    return ops;
  }

  async create(
    collection: ResolvedCollection,
    id: string,
    data: JsonObject,
    tag?: string,
  ): Promise<FeatureRecord> {
    const recordKey = this.#keys.record(id);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const meta = await this.#adapter.get(this.#keys.meta);
      const count = meta ? parseCount(meta.value) : 0;
      if (count === undefined) throw new StorageError('corrupt_record', 'record count is corrupt');
      const existing = await this.get(id);
      if (existing) throw new StorageConflictError('record already exists', existing);
      if (count >= collection.definition.maxRecordsPerTenant) {
        throw new StorageError(
          'record_limit',
          `collection ${collection.name} holds ${collection.definition.maxRecordsPerTenant} records for this tenant`,
        );
      }
      const now = this.#now().toISOString();
      const envelope = {
        id,
        createdAt: now,
        updatedAt: now,
        updatedBy: this.#actorId,
        schemaVersion: collection.definition.version,
        body: data,
        ...(tag === undefined ? {} : { attempt: tag }),
      };
      const ops: CommitOp[] = [
        { key: recordKey, value: encodeRecord(envelope), expectedVersion: null },
        {
          key: this.#keys.meta,
          value: encodeJson({ count: count + 1 }),
          expectedVersion: meta?.version ?? null,
        },
        ...(await this.#indexOps(collection, id, undefined, data)),
      ];
      const result = await this.#adapter.commit(ops);
      if (result.ok) return { ...envelope, version: result.versions[0] ?? 1 };
      // Any failed precondition: if the record appeared, it is a conflict; else retry.
      await backoff(attempt);
    }
    throw new StorageError('busy', `collection ${collection.name} is busy; retry`);
  }

  async update(
    collection: ResolvedCollection,
    id: string,
    data: JsonObject,
    expected: number,
    tag?: string,
  ): Promise<FeatureRecord> {
    const recordKey = this.#keys.record(id);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const current = await this.get(id);
      if (!current || current.version !== expected) {
        throw new StorageConflictError(
          current ? 'record version changed' : 'record does not exist',
          current,
        );
      }
      const envelope = {
        id,
        createdAt: current.createdAt,
        updatedAt: this.#now().toISOString(),
        updatedBy: this.#actorId,
        schemaVersion: collection.definition.version,
        body: data,
        ...(tag === undefined ? {} : { attempt: tag }),
      };
      const ops: CommitOp[] = [
        { key: recordKey, value: encodeRecord(envelope), expectedVersion: expected },
        ...(await this.#indexOps(collection, id, current.body, data)),
      ];
      const result = await this.#adapter.commit(ops);
      if (result.ok) return { ...envelope, version: result.versions[0] ?? expected + 1 };
      await backoff(attempt);
    }
    throw new StorageError('busy', `collection ${collection.name} is busy; retry`);
  }
}
