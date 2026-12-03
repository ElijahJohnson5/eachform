/**
 * The tenant-scoped feature store (ADR-0011): every rule of spec §5.4 is enforced here, above a
 * dumb {@link StorageAdapter}.
 *
 * - Keys come only from trusted values (`keys.ts`): app and environment from the server config,
 *   tenant and actor from `resolveContext`, feature and collection from the feature's
 *   declaration (which the caller takes from the runtime's authenticated resolution, never from
 *   the browser), record ids and index values after validation.
 * - Declarations are protocol `feature-storage` collections (validated by `@adaptive/protocol`,
 *   compiled once per declaration). Bodies are validated against the collection's record schema
 *   on every write and bounded by `maxRecordBytes` (RFC 8785 canonical bytes); each tenant holds
 *   at most `maxRecordsPerTenant` records per collection. Reads do not re-validate: a record
 *   written under a newer, additive version stays readable after a rollback.
 * - Writes are optimistic (`expectedVersion`). Index entries and the tenant's record count change
 *   in the same atomic commit as the record.
 * - Pages hold at most 50 records; queries are equality on a declared index only.
 * - A collection may only change as the protocol's `checkCollectionCompatibility` allows (new
 *   optional properties, new indexes on them, a larger `maxRecordBytes`), checked against the
 *   tenant's schema registry the first time each version is used. An index on a new property
 *   needs no backfill: no stored record has a value for it.
 * - The registry is per tenant and records a version only when a record is **written** under it
 *   (after the compatibility check passed); reads only check (WP-P2R finding 6). A collection
 *   declaration comes from the runtime's answer, which the SDK cannot verify beyond its shape: a
 *   forged answer (say, version 2^53 − 1) rendered once changes nothing, and one written under
 *   binds only the tenant whose user submitted it, never the environment.
 * - Keys carry no feature revision, so data persists across revisions and rollbacks. Deletion is
 *   out of scope for Phase 2.
 *
 * {@link StorageService.featureStore} is the SDK-internal entry point for the submit and slot
 * routes; it is not exported from `@adaptive/server`.
 */

/* oxlint-disable no-await-in-loop -- retry loops: each attempt re-reads what the previous
   one found changed, so attempts cannot run in parallel. */

import {
  ProtocolError,
  canonicalBytes,
  checkCollectionCompatibility,
  digestJson,
  validateValue,
} from '@adaptive/protocol';
import type { CollectionDefinition, FeatureStorage } from '@adaptive/protocol';

import type { TrustedContext } from '../context.ts';
import { NotJsonError, isJsonObject, toJsonData } from '../json-data.ts';
import type { JsonObject } from '../json-data.ts';
import type { AdaptiveLogger } from '../logger.ts';
import { SchemaError, compileSchema } from '../schema.ts';
import type { CompiledSchema } from '../schema.ts';
import type { CommitOp, StorageAdapter } from './adapter.ts';
import { StorageConflictError, StorageError } from './errors.ts';
import { KeyError, PATTERNS, collectionKeys, isRecordId, schemaRegistryKey } from './keys.ts';
import type { CollectionKeys, KeyScope } from './keys.ts';
import { ATTEMPT_PATTERN, decodeRecord, encodeRecord } from './record.ts';
import type { FeatureRecord, RecordPage } from './record.ts';

/** Largest page of {@link CollectionStore.list} and {@link CollectionStore.findBy}. */
export const MAX_PAGE_SIZE = 50;
/** Page size when none is given. */
export const DEFAULT_PAGE_SIZE = 20;
/** Attempts for internal contention (the tenant's record count, index entries) before `busy`. */
const MAX_ATTEMPTS = 20;
/** Deepest record body nesting. */
const MAX_BODY_DEPTH = 32;
/** Versions one collection may register (bounds the registry entry's size). */
const MAX_REGISTERED_VERSIONS = 256;
/** Compiled collection schemas kept per process. */
const MAX_COMPILED = 1024;
/** Registry checks that passed, remembered per process. */
const MAX_CHECKED = 10_000;
/** Most collections one feature declares (protocol `feature-storage`). */
const MAX_COLLECTIONS = 16;

/** A protocol-valid collection with its compiled record schema. */
interface ResolvedCollection {
  readonly name: string;
  readonly definition: CollectionDefinition;
  readonly schema: CompiledSchema;
}

/** The feature whose data is accessed, as the runtime's authenticated resolution names it. */
export interface FeatureStorageTarget {
  /** Feature id (kebab-case). */
  readonly id: string;
  /**
   * The feature's `feature-storage` document (manifest `storage`), or the part of it a
   * `slot-resolution` panel carries (its `collections`).
   */
  readonly storage: FeatureStorage;
  /**
   * Collections the feature's installation grants. Omitted: every declared collection. A
   * collection must be both declared and granted.
   */
  readonly grantedCollections?: readonly string[];
}

/** Paging options. */
export interface PageOptions {
  /** 1 to {@link MAX_PAGE_SIZE}; default {@link DEFAULT_PAGE_SIZE}. */
  readonly limit?: number | undefined;
  /** `cursor` of the previous page. */
  readonly cursor?: string | undefined;
}

/** Write precondition: `null` creates (the record must not exist), a number updates. */
export interface WriteOptions {
  readonly expectedVersion: number | null;
  /**
   * Opaque tag of this write attempt (64 lower-case hex), stored with the new version so a
   * transport retry of the same attempt can be told apart from a new one (WP-P2R finding 5).
   */
  readonly attempt?: string | undefined;
}

/** One collection of one feature, seen by one tenant and actor. */
export interface CollectionStore {
  readonly name: string;
  /** The record, or `null` if there is none. */
  get(id: string): Promise<FeatureRecord | null>;
  /** Records in id order, at most {@link MAX_PAGE_SIZE} per page. */
  list(options?: PageOptions): Promise<RecordPage>;
  /** Records whose declared index `field` equals `value`, in id order, paged like `list`. */
  findBy(
    field: string,
    value: string | number | boolean,
    options?: PageOptions,
  ): Promise<RecordPage>;
  /** Creates a record. @throws {StorageConflictError} if it exists */
  create(id: string, data: unknown): Promise<FeatureRecord>;
  /** Replaces a record's body. @throws {StorageConflictError} unless its version is `expectedVersion` */
  update(
    id: string,
    data: unknown,
    options: { readonly expectedVersion: number },
  ): Promise<FeatureRecord>;
  /** `create` when `expectedVersion` is `null`, else `update` (the form submit path). */
  save(id: string, data: unknown, options: WriteOptions): Promise<FeatureRecord>;
  /**
   * Checks a body exactly as a write would (record schema, `maxRecordBytes`) without writing.
   * @throws {StorageError} `invalid_record` or `record_too_large`
   */
  validate(data: unknown): Promise<void>;
}

/** A feature's storage for one tenant and actor. */
export interface FeatureStore {
  readonly feature: string;
  readonly tenantId: string;
  /**
   * The named collection. @throws {StorageError} `collection_not_declared` or
   * `collection_not_granted`
   */
  collection(name: string): CollectionStore;
}

/** Options of {@link StorageService}. */
export interface StorageServiceOptions {
  readonly adapter: StorageAdapter;
  readonly scope: KeyScope;
  readonly logger: Required<AdaptiveLogger>;
  /** Clock for `createdAt` / `updatedAt`. Default `() => new Date()`. */
  readonly now?: () => Date;
}

/** What the schema registry stores per tenant and feature collection. */
interface RegistryEntry {
  /** The highest version registered, and its definition (what later versions must extend). */
  readonly latest: number;
  readonly definition: CollectionDefinition;
  /** Digest of the canonical definition per version ever registered. */
  readonly digests: Readonly<Record<string, string>>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function encodeJson(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    return undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Random backoff that grows with the attempt, at most 50 ms. */
function backoff(attempt: number): Promise<void> {
  return sleep(Math.random() * Math.min(2 ** attempt, 50));
}

/** Cursors are the last record id, base64url-encoded so callers treat them as opaque. */
function encodeCursor(id: string): string {
  return Buffer.from(id, 'utf8').toString('base64url');
}

function decodeCursor(cursor: unknown): string {
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 100) {
    throw new StorageError('invalid_query', 'invalid cursor');
  }
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isRecordId(id) || encodeCursor(id) !== cursor) {
    throw new StorageError('invalid_query', 'invalid cursor');
  }
  return id;
}

function pageLimit(limit: unknown): number {
  if (limit === undefined) return DEFAULT_PAGE_SIZE;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw new StorageError('invalid_query', `limit must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  }
  return limit;
}

function assertRecordId(id: unknown): asserts id is string {
  if (!isRecordId(id)) {
    throw new StorageError('invalid_id', `record ids must match ${PATTERNS.recordId.source}`);
  }
}

/** The value a record contributes to an index on `field`, or `undefined` for none. */
function indexValueOf(data: JsonObject, field: string): string | number | boolean | undefined {
  const value = data[field];
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? value
    : undefined;
}

/**
 * The storage layer of one {@link AdaptiveServer}: compiled collections, the schema registry
 * check, and {@link featureStore} for tenant-scoped access.
 */
export class StorageService {
  readonly #adapter: StorageAdapter;
  readonly #scope: KeyScope;
  readonly #logger: Required<AdaptiveLogger>;
  readonly #now: () => Date;
  /**
   * Compiled collections by feature, name and canonical digest of the declaration: each distinct
   * declaration compiles once, even when every request brings a fresh copy of it.
   */
  readonly #byDigest = new Map<string, ResolvedCollection>();
  /** Registry checks (`read`) and registrations (`write`) that passed or run, in this process. */
  readonly #registered = new Map<string, Promise<void>>();

  constructor(options: StorageServiceOptions) {
    this.#adapter = options.adapter;
    this.#scope = options.scope;
    this.#logger = options.logger;
    this.#now = options.now ?? (() => new Date());
  }

  /**
   * The storage of `feature` for the tenant and actor in `context`. Validates the context and
   * the declaration's shape now; each collection is compiled and checked against the schema
   * registry on first use.
   *
   * @throws {StorageError} `invalid_context` or `invalid_declaration`
   */
  featureStore(context: TrustedContext, feature: FeatureStorageTarget): FeatureStore {
    const tenantId: unknown = context?.tenantId;
    const actorId: unknown = context?.actor?.id;
    if (typeof tenantId !== 'string' || !PATTERNS.tenantId.test(tenantId)) {
      throw new StorageError('invalid_context', 'context has no valid tenantId');
    }
    if (typeof actorId !== 'string' || !PATTERNS.actorId.test(actorId)) {
      throw new StorageError('invalid_context', 'context has no valid actor id');
    }
    const featureId: unknown = feature?.id;
    if (
      typeof featureId !== 'string' ||
      !PATTERNS.feature.test(featureId) ||
      featureId.length > 64
    ) {
      throw new StorageError('invalid_declaration', 'invalid feature id');
    }
    checkStorageShape(featureId, feature.storage);
    const declared = feature.storage.collections;
    const granted =
      feature.grantedCollections === undefined ? undefined : new Set(feature.grantedCollections);
    return {
      feature: featureId,
      tenantId,
      collection: (name: string): CollectionStore => {
        if (typeof name !== 'string' || !Object.hasOwn(declared, name)) {
          throw new StorageError(
            'collection_not_declared',
            `feature ${featureId} does not declare that collection`,
          );
        }
        if (granted && !granted.has(name)) {
          throw new StorageError(
            'collection_not_granted',
            `collection ${name} is not granted to feature ${featureId}`,
          );
        }
        return this.#collectionStore(featureId, name, declared[name], tenantId, actorId);
      },
    };
  }

  /**
   * Compiles every collection of `feature` and registers it in `tenantId`'s schema registry (as
   * a write would), so an incompatible schema fails at load time instead of at the first write.
   *
   * @throws {StorageError} `invalid_declaration`, `invalid_context` or `incompatible_schema`
   */
  async checkFeature(tenantId: string, feature: FeatureStorageTarget): Promise<void> {
    if (typeof tenantId !== 'string' || !PATTERNS.tenantId.test(tenantId)) {
      throw new StorageError('invalid_context', 'invalid tenantId');
    }
    const featureId: unknown = feature?.id;
    if (
      typeof featureId !== 'string' ||
      !PATTERNS.feature.test(featureId) ||
      featureId.length > 64
    ) {
      throw new StorageError('invalid_declaration', 'invalid feature id');
    }
    checkStorageShape(featureId, feature.storage);
    for (const [name, declaration] of Object.entries(feature.storage.collections)) {
      await this.#ready(
        tenantId,
        feature.id,
        this.#resolve(feature.id, name, declaration),
        'write',
      );
    }
  }

  #resolve(feature: string, name: string, declaration: unknown): ResolvedCollection {
    let digest: string;
    try {
      digest = digestJson(toJsonData(declaration));
    } catch {
      throw new StorageError(
        'invalid_declaration',
        `feature ${feature} collection ${name}: not JSON`,
      );
    }
    const key = `${feature}\n${name}\n${digest}`;
    let resolved = this.#byDigest.get(key);
    if (!resolved) {
      resolved = compileCollection(feature, name, declaration);
      // Bounded: the oldest compiled declaration goes first.
      if (this.#byDigest.size >= MAX_COMPILED) {
        const oldest = this.#byDigest.keys().next();
        if (!oldest.done) this.#byDigest.delete(oldest.value);
      }
      this.#byDigest.set(key, resolved);
    }
    return resolved;
  }

  /**
   * Checks (once per process, tenant and version) that `collection` fits the tenant's schema
   * registry; `write` also records the version (a record is about to be written under it).
   */
  #ready(
    tenantId: string,
    feature: string,
    collection: ResolvedCollection,
    mode: 'read' | 'write',
  ): Promise<void> {
    const digest = digestJson(collection.definition);
    const id = `${tenantId}\n${feature}\n${collection.name}\n${collection.definition.version}\n${digest}`;
    // A registration also answers later reads.
    const registered = this.#registered.get(`write\n${id}`);
    if (registered) return registered;
    const key = `${mode}\n${id}`;
    let check = this.#registered.get(key);
    if (!check) {
      check = this.#register(tenantId, feature, collection, digest, mode === 'write');
      // A failure (incompatible schema, backend error) is re-checked on the next call.
      check.catch(() => this.#registered.delete(key));
      // Bounded: the oldest check goes first (and is simply made again when needed).
      if (this.#registered.size >= MAX_CHECKED) {
        const oldest = this.#registered.keys().next();
        if (!oldest.done) this.#registered.delete(oldest.value);
      }
      this.#registered.set(key, check);
    }
    return check;
  }

  async #register(
    tenantId: string,
    feature: string,
    collection: ResolvedCollection,
    digest: string,
    record: boolean,
  ): Promise<void> {
    let key: string;
    try {
      key = schemaRegistryKey(this.#scope, tenantId, feature, collection.name);
    } catch (error) {
      if (error instanceof KeyError) throw new StorageError('invalid_context', error.message);
      throw error;
    }
    const { definition } = collection;
    const label = `feature ${feature} collection ${collection.name} version ${definition.version}`;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const stored = await this.#adapter.get(key);
      let next: RegistryEntry;
      if (stored === null) {
        next = {
          latest: definition.version,
          definition,
          digests: { [definition.version]: digest },
        };
      } else {
        const entry = parseRegistry(stored.value);
        if (!entry)
          throw new StorageError('corrupt_record', `${label}: schema registry is corrupt`);
        const known = entry.digests[String(definition.version)];
        if (known !== undefined) {
          // A version seen before (also a rollback to it) must be exactly the same definition.
          if (known === digest) return;
          throw this.#incompatible(feature, collection, 'same_version_changed');
        }
        if (Object.keys(entry.digests).length >= MAX_REGISTERED_VERSIONS) {
          throw this.#incompatible(
            feature,
            collection,
            `at most ${MAX_REGISTERED_VERSIONS} versions per collection`,
          );
        }
        // The protocol's rule against the latest definition: an unknown lower version is
        // `version_decreased`, a higher one must be additive (new indexes only on new properties).
        const issues = checkCollectionCompatibility(collection.name, entry.definition, definition);
        if (issues.length > 0) {
          const reason = issues.map((issue) => `${issue.code} at ${issue.at}`).join(', ');
          throw this.#incompatible(feature, collection, reason);
        }
        next = {
          latest: Math.max(entry.latest, definition.version),
          // The definition later versions must extend: the highest registered one.
          definition: definition.version > entry.latest ? definition : entry.definition,
          digests: { ...entry.digests, [definition.version]: digest },
        };
      }
      // A read only checks: nothing is recorded until a record is written under this version.
      if (!record) return;
      const result = await this.#adapter.commit([
        { key, value: encodeJson(next), expectedVersion: stored?.version ?? null },
      ]);
      if (result.ok) {
        this.#logger.info('adaptive.storage.schema_registered', {
          feature,
          collection: collection.name,
          version: definition.version,
        });
        return;
      }
      await backoff(attempt);
    }
    throw new StorageError('busy', `${label}: schema registry is busy`);
  }

  #incompatible(feature: string, collection: ResolvedCollection, reason: string): StorageError {
    const { version } = collection.definition;
    this.#logger.error('adaptive.storage.incompatible_schema', {
      feature,
      collection: collection.name,
      version,
      reason,
    });
    return new StorageError(
      'incompatible_schema',
      `feature ${feature} collection ${collection.name} version ${version}: ${reason}`,
    );
  }

  #collectionStore(
    feature: string,
    name: string,
    declaration: unknown,
    tenantId: string,
    actorId: string,
  ): CollectionStore {
    let keys: CollectionKeys;
    try {
      keys = collectionKeys(this.#scope, tenantId, feature, name);
    } catch (error) {
      if (error instanceof KeyError) throw new StorageError('invalid_context', error.message);
      throw error;
    }
    const open = async (mode: 'read' | 'write'): Promise<ResolvedCollection> => {
      const collection = this.#resolve(feature, name, declaration);
      await this.#ready(tenantId, feature, collection, mode);
      return collection;
    };
    const ops = new CollectionOps(this.#adapter, keys, actorId, this.#now, this.#logger, feature);
    return {
      name,
      get: async (id) => {
        assertRecordId(id);
        await open('read');
        return ops.get(id);
      },
      list: async (options = {}) => {
        const limit = pageLimit(options.limit);
        const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
        await open('read');
        return ops.list(limit, after);
      },
      findBy: async (field, value, options = {}) => {
        const limit = pageLimit(options.limit);
        const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
        const { definition } = await open('read');
        if (!definition.indexes.includes(field)) {
          throw new StorageError('invalid_query', `${field} is not an index of collection ${name}`);
        }
        const type = definition.record.properties[field]?.type;
        const matches =
          (type === 'string' && typeof value === 'string' && value.isWellFormed()) ||
          (type === 'integer' && Number.isSafeInteger(value)) ||
          (type === 'boolean' && typeof value === 'boolean');
        if (!matches) throw new StorageError('invalid_query', `invalid value for index ${field}`);
        return ops.findBy(field, value, limit, after);
      },
      create: async (id, data) => {
        assertRecordId(id);
        const collection = await open('write');
        return ops.create(collection, id, validateBody(collection, data));
      },
      update: async (id, data, options) => {
        assertRecordId(id);
        const expected = expectedVersion(options?.expectedVersion, false);
        const collection = await open('write');
        return ops.update(collection, id, validateBody(collection, data), expected);
      },
      validate: async (data) => {
        validateBody(await open('read'), data);
      },
      save: async (id, data, options) => {
        assertRecordId(id);
        const expected = expectedVersion(options?.expectedVersion, true);
        const attempt = options?.attempt;
        if (
          attempt !== undefined &&
          (typeof attempt !== 'string' || !ATTEMPT_PATTERN.test(attempt))
        ) {
          throw new StorageError('invalid_query', 'attempt must be 64 lower-case hex');
        }
        const collection = await open('write');
        const body = validateBody(collection, data);
        return expected === null
          ? ops.create(collection, id, body, attempt)
          : ops.update(collection, id, body, expected, attempt);
      },
    };
  }
}

function expectedVersion(value: unknown, allowNull: true): number | null;
function expectedVersion(value: unknown, allowNull: false): number;
function expectedVersion(value: unknown, allowNull: boolean): number | null {
  if (value === null && allowNull) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value;
  throw new StorageError(
    'invalid_query',
    allowNull
      ? 'expectedVersion must be null or an integer ≥ 1'
      : 'expectedVersion must be an integer ≥ 1',
  );
}

/**
 * Checks a storage document's shape without compiling anything: protocol 1, at most 16
 * collections with valid names. Each collection is validated and compiled on first use.
 *
 * @throws {StorageError} `invalid_declaration`
 */
function checkStorageShape(feature: string, storage: unknown): asserts storage is FeatureStorage {
  const invalid = (reason: string) =>
    new StorageError('invalid_declaration', `feature ${feature}: ${reason}`);
  if (!isJsonObject(storage) || storage['protocol'] !== 1) {
    throw invalid('storage must be { protocol: 1, collections }');
  }
  const collections = storage['collections'];
  if (!isJsonObject(collections)) throw invalid('storage.collections must be an object');
  const names = Object.keys(collections);
  if (names.length > MAX_COLLECTIONS) throw invalid(`at most ${MAX_COLLECTIONS} collections`);
  if (!names.every((name) => PATTERNS.collection.test(name))) {
    throw invalid(`collection names must match ${PATTERNS.collection.source}`);
  }
}

/**
 * Keywords that make a JSON Schema validator run a regular expression. The protocol's record
 * schema subset has none of them (WP-P2R finding 1: a feature-supplied pattern runs on V8's
 * backtracking engine, on the host's event loop, against browser-submitted values). Checked again
 * here, before Ajv sees the schema, so no path that skips the protocol validator can compile one.
 */
const REGEX_KEYWORDS: ReadonlySet<string> = new Set([
  'pattern',
  'patternProperties',
  'propertyNames',
  'format',
]);

/** The first regular-expression keyword anywhere in `schema` (keyword positions only). */
export function regexKeyword(schema: unknown, depth = 0): string | undefined {
  if (depth > MAX_BODY_DEPTH * 2 || typeof schema !== 'object' || schema === null) {
    return undefined;
  }
  if (Array.isArray(schema)) {
    for (const item of schema) {
      const found = regexKeyword(item, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  for (const [keyword, value] of Object.entries(schema)) {
    if (REGEX_KEYWORDS.has(keyword)) return keyword;
    // `enum`/`const` hold values, never keywords.
    if (keyword === 'enum' || keyword === 'const') continue;
    // `properties` maps field names (which may well be `format`) to schemas.
    const children =
      keyword === 'properties' && typeof value === 'object' && value !== null
        ? Object.values(value)
        : [value];
    for (const child of children) {
      const found = regexKeyword(child, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * Validates one collection as a protocol `feature-storage` collection (schema and semantic
 * stages: the closed record schema subset, `required`, indexes and the protocol's limits) and
 * compiles its record schema for the SDK's own validation. The subset has no regular-expression
 * keyword, and the compiled schema is checked for one again before Ajv compiles it.
 *
 * @throws {StorageError} `invalid_declaration`
 */
function compileCollection(
  feature: string,
  name: string,
  declaration: unknown,
): ResolvedCollection {
  const label = `feature ${feature} collection ${name}`;
  let definition: CollectionDefinition;
  let record: JsonObject;
  try {
    const copy = toJsonData(declaration);
    validateValue('feature-storage', { protocol: 1, collections: { [name]: copy } });
    if (!isJsonObject(copy) || !isJsonObject(copy['record'])) throw new Error('unreachable');
    record = copy['record'];
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated just above
    definition = copy as unknown as CollectionDefinition;
  } catch (error) {
    if (error instanceof ProtocolError) {
      throw new StorageError('invalid_declaration', `${label}: ${error.stage}: ${error.message}`);
    }
    if (error instanceof NotJsonError) {
      throw new StorageError('invalid_declaration', `${label}: not JSON`);
    }
    throw error;
  }
  const keyword = regexKeyword(record);
  if (keyword !== undefined) {
    throw new StorageError('invalid_declaration', `${label}: record schema uses \`${keyword}\``);
  }
  let schema: CompiledSchema;
  try {
    schema = compileSchema(record, 'input', label);
  } catch (error) {
    if (error instanceof SchemaError) throw new StorageError('invalid_declaration', error.message);
    throw error;
  }
  return { name, definition, schema };
}

/** Copies a body as protocol JSON, checks its size and validates it against the schema. */
function validateBody(collection: ResolvedCollection, data: unknown): JsonObject {
  let body: unknown;
  try {
    body = toJsonData(data, MAX_BODY_DEPTH);
  } catch (error) {
    const reason = error instanceof NotJsonError ? error.message : 'not JSON';
    throw new StorageError('invalid_record', 'record is not plain JSON', [reason]);
  }
  if (!isJsonObject(body)) throw new StorageError('invalid_record', 'record must be an object');
  const { maxRecordBytes } = collection.definition;
  if (canonicalBytes(body).byteLength > maxRecordBytes) {
    throw new StorageError('record_too_large', `record is larger than ${maxRecordBytes} bytes`);
  }
  const errors = collection.schema.check(body);
  if (errors) {
    throw new StorageError(
      'invalid_record',
      `record does not match collection ${collection.name}`,
      errors,
    );
  }
  return body;
}

function parseRegistry(bytes: Uint8Array): RegistryEntry | undefined {
  const value = parseJson(bytes);
  if (!isJsonObject(value)) return undefined;
  const { latest, definition, digests } = value;
  if (
    typeof latest !== 'number' ||
    !isJsonObject(digests) ||
    !Object.values(digests).every((digest) => typeof digest === 'string')
  ) {
    return undefined;
  }
  try {
    // What this SDK registered after validating it; checked again, it is read from storage.
    validateValue('feature-storage', { protocol: 1, collections: { registered: definition } });
  } catch {
    return undefined;
  }
  return {
    latest,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated just above
    definition: definition as unknown as CollectionDefinition,
    digests: Object.fromEntries(
      Object.entries(digests).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    ),
  };
}

function parseCount(bytes: Uint8Array): number | undefined {
  const value = parseJson(bytes);
  if (!isJsonObject(value)) return undefined;
  const count = value['count'];
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

/** Record operations on one tenant's collection, after validation. */
class CollectionOps {
  readonly #adapter: StorageAdapter;
  readonly #keys: CollectionKeys;
  readonly #actorId: string;
  readonly #now: () => Date;
  readonly #logger: Required<AdaptiveLogger>;
  readonly #feature: string;

  constructor(
    adapter: StorageAdapter,
    keys: CollectionKeys,
    actorId: string,
    now: () => Date,
    logger: Required<AdaptiveLogger>,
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
      this.#logger.error('adaptive.storage.corrupt_record', { feature: this.#feature });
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
      this.#logger.error('adaptive.storage.corrupt_record', { feature: this.#feature });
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
