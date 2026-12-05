// Feature storage declarations: shape checks, compiled collections, record bodies and the
// per-tenant schema registry entry.

import { ProtocolError, canonicalBytes, validateValue } from '@eachform/protocol';
import type { CollectionDefinition, FeatureStorage } from '@eachform/protocol';

import { NotJsonError, isJsonObject, toJsonData } from '../json-data.ts';
import type { JsonObject } from '../json-data.ts';
import { SchemaError, compileSchema } from '../schema.ts';
import type { CompiledSchema } from '../schema.ts';
import { StorageError } from './errors.ts';
import { PATTERNS } from './keys.ts';
import { kindProblems } from './kind-check.ts';

/** Deepest record body nesting. */
const MAX_BODY_DEPTH = 32;

/** Most collections one feature declares (protocol `feature-storage`). */
const MAX_COLLECTIONS = 16;

/** A protocol-valid collection with its compiled record schema. */
export interface ResolvedCollection {
  readonly name: string;
  readonly definition: CollectionDefinition;
  readonly schema: CompiledSchema;
}

/** What the schema registry stores per tenant and feature collection. */
export interface RegistryEntry {
  /** The highest version registered, and its definition (what later versions must extend). */
  readonly latest: number;
  readonly definition: CollectionDefinition;
  /** Digest of the canonical definition per version ever registered. */
  readonly digests: Readonly<Record<string, string>>;
}

export const encoder: TextEncoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function encodeJson(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}

export function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    return undefined;
  }
}

/**
 * Checks a storage document's shape without compiling anything: protocol 1, at most 16
 * collections with valid names. Each collection is validated and compiled on first use.
 *
 * @throws {StorageError} `invalid_declaration`
 */
export function checkStorageShape(
  feature: string,
  storage: unknown,
): asserts storage is FeatureStorage {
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
export function compileCollection(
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
export function validateBody(collection: ResolvedCollection, data: unknown): JsonObject {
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
  // The record schema, then the field kinds' value rules (ADR-0035) it cannot state.
  const errors = collection.schema.check(body) ?? kindProblems(collection.schema.json, body);
  if (errors) {
    throw new StorageError(
      'invalid_record',
      `record does not match collection ${collection.name}`,
      errors,
    );
  }
  return body;
}

export function parseRegistry(bytes: Uint8Array): RegistryEntry | undefined {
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
