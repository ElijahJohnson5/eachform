/**
 * The feature storage declaration (the manifest's `storage` document) and its validation.
 *
 * DRAFT: these types and checks follow `docs/plans/phase2-shared-contracts.md` §1 until P2-P
 * lands the canonical `feature-storage` schema in `protocol/`. Then swap
 * {@link FeatureStorageDeclaration} / {@link CollectionDeclaration} for the generated types from
 * `@adaptive/protocol` and validate with `validateValue('feature-storage', …)` before
 * {@link resolveDeclaration}; the SDK-side checks below (compiled schema, index field types)
 * stay.
 */

import { isJsonObject, toJsonData } from '../json-data.ts';
import type { JsonObject } from '../json-data.ts';
import { SchemaError, compileSchema } from '../schema.ts';
import type { CompiledSchema } from '../schema.ts';
import { PATTERNS } from './keys.ts';

/** One collection of a feature's storage (draft §1). */
export interface CollectionDeclaration {
  /** Collection schema version, an integer ≥ 1. A new version must be additive. */
  readonly version: number;
  /** JSON Schema 2020-12 of the record body: `type: object`, `additionalProperties: false`. */
  readonly record: Readonly<Record<string, unknown>>;
  /** Top-level scalar fields (string, integer or boolean) to index; at most 4. */
  readonly indexes?: readonly string[];
  /** Largest record body in UTF-8 JSON bytes. Default 8 KiB, at most 64 KiB. */
  readonly maxRecordBytes?: number;
  /** Most records one tenant may hold in the collection. Default 100 000. */
  readonly maxRecordsPerTenant?: number;
}

/** A feature's `feature-storage` document (draft §1). */
export interface FeatureStorageDeclaration {
  readonly protocol: 1;
  readonly collections: Readonly<Record<string, CollectionDeclaration>>;
}

export const MAX_COLLECTIONS = 16;
export const MAX_INDEXES = 4;
export const DEFAULT_MAX_RECORD_BYTES: number = 8 * 1024;
export const MAX_RECORD_BYTES: number = 64 * 1024;
export const DEFAULT_MAX_RECORDS_PER_TENANT = 100_000;
export const MAX_RECORDS_PER_TENANT = 10_000_000;
/** Largest record schema (UTF-8 JSON); the schema registry stores it next to its history. */
export const MAX_RECORD_SCHEMA_BYTES: number = 32 * 1024;

const INDEXABLE_TYPES = new Set(['string', 'integer', 'boolean']);

/** A declaration failed validation. */
export class DeclarationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeclarationError';
  }
}

/** A validated collection with its compiled record schema. */
export interface ResolvedCollection {
  readonly name: string;
  readonly version: number;
  /** The record schema as plain JSON (what the schema registry stores and compares). */
  readonly record: JsonObject;
  readonly schema: CompiledSchema;
  readonly indexes: readonly string[];
  readonly maxRecordBytes: number;
  readonly maxRecordsPerTenant: number;
}

function positiveInteger(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;
}

/**
 * Validates one collection declaration and compiles its record schema.
 *
 * @throws {DeclarationError}
 */
export function resolveCollection(
  feature: string,
  name: string,
  declaration: unknown,
): ResolvedCollection {
  const label = `feature ${feature} collection ${name}`;
  if (!PATTERNS.collection.test(name)) {
    throw new DeclarationError(`${label}: name must match ${PATTERNS.collection.source}`);
  }
  if (!isJsonObject(declaration)) throw new DeclarationError(`${label}: must be an object`);
  const { version, record, indexes = [], maxRecordBytes, maxRecordsPerTenant } = declaration;
  if (!positiveInteger(version, 2 ** 31 - 1)) {
    throw new DeclarationError(`${label}: version must be an integer ≥ 1`);
  }
  let json: JsonObject;
  try {
    const copy = toJsonData(record);
    if (!isJsonObject(copy)) throw new DeclarationError(`${label}: record must be a JSON Schema`);
    json = copy;
  } catch (error) {
    if (error instanceof DeclarationError) throw error;
    throw new DeclarationError(`${label}: record is not plain JSON`);
  }
  if (json['type'] !== 'object' || json['additionalProperties'] !== false) {
    throw new DeclarationError(
      `${label}: record must be { type: 'object', additionalProperties: false, properties }`,
    );
  }
  if (new TextEncoder().encode(JSON.stringify(json)).byteLength > MAX_RECORD_SCHEMA_BYTES) {
    throw new DeclarationError(
      `${label}: record schema is larger than ${MAX_RECORD_SCHEMA_BYTES} bytes`,
    );
  }
  const properties = json['properties'];
  if (!isJsonObject(properties)) throw new DeclarationError(`${label}: record needs properties`);
  let schema: CompiledSchema;
  try {
    schema = compileSchema(json, 'input', label);
  } catch (error) {
    if (error instanceof SchemaError) throw new DeclarationError(error.message);
    throw error;
  }
  if (!Array.isArray(indexes) || indexes.length > MAX_INDEXES) {
    throw new DeclarationError(`${label}: indexes must be an array of at most ${MAX_INDEXES}`);
  }
  const seen = new Set<string>();
  for (const field of indexes) {
    if (typeof field !== 'string' || !PATTERNS.field.test(field) || seen.has(field)) {
      throw new DeclarationError(`${label}: indexes must be distinct field names`);
    }
    seen.add(field);
    const property = properties[field];
    const type = isJsonObject(property) ? property['type'] : undefined;
    if (typeof type !== 'string' || !INDEXABLE_TYPES.has(type)) {
      throw new DeclarationError(
        `${label}: index ${field} must name a top-level property of type string, integer or boolean`,
      );
    }
  }
  if (maxRecordBytes !== undefined && !positiveInteger(maxRecordBytes, MAX_RECORD_BYTES)) {
    throw new DeclarationError(`${label}: maxRecordBytes must be 1 to ${MAX_RECORD_BYTES}`);
  }
  if (
    maxRecordsPerTenant !== undefined &&
    !positiveInteger(maxRecordsPerTenant, MAX_RECORDS_PER_TENANT)
  ) {
    throw new DeclarationError(
      `${label}: maxRecordsPerTenant must be 1 to ${MAX_RECORDS_PER_TENANT}`,
    );
  }
  return {
    name,
    version,
    record: json,
    schema,
    indexes: [...seen],
    maxRecordBytes: maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES,
    maxRecordsPerTenant: maxRecordsPerTenant ?? DEFAULT_MAX_RECORDS_PER_TENANT,
  };
}

/**
 * Checks the document's shape (protocol, collection count and names) without compiling any
 * schema; collections are compiled lazily, on first use, by {@link resolveCollection}.
 *
 * @throws {DeclarationError}
 */
export function checkDeclarationShape(
  feature: string,
  declaration: unknown,
): asserts declaration is FeatureStorageDeclaration {
  if (!isJsonObject(declaration) || declaration['protocol'] !== 1) {
    throw new DeclarationError(`feature ${feature}: storage must be { protocol: 1, collections }`);
  }
  const collections = declaration['collections'];
  if (!isJsonObject(collections)) {
    throw new DeclarationError(`feature ${feature}: storage.collections must be an object`);
  }
  const names = Object.keys(collections);
  if (names.length > MAX_COLLECTIONS) {
    throw new DeclarationError(`feature ${feature}: at most ${MAX_COLLECTIONS} collections`);
  }
  for (const name of names) {
    if (!PATTERNS.collection.test(name)) {
      throw new DeclarationError(
        `feature ${feature}: collection names must match ${PATTERNS.collection.source}`,
      );
    }
  }
}
