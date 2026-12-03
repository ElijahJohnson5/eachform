/**
 * Record schemas of feature collections (draft §1), compiled for the SDK's own checks on the
 * routes: record bodies read for a panel and values written by a form.
 *
 * **Merge note (P2-S):** P2-S's store validates records itself; once it lands, reads and writes
 * go through it and this module only serves the form/field compatibility check.
 *
 * The declaration comes from the feature bundle via the authenticated runtime, so it is
 * untrusted author input: it must be a closed object schema (`type: object`,
 * `additionalProperties: false`), at most 16 KiB canonical, and compile under Ajv; anything else
 * makes the collection unusable (the panel is dropped). Compiled schemas are cached by
 * canonical text, bounded.
 */

import { canonicalize } from '@adaptive/protocol';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv/dist/2020.js';

import { isJsonObject } from './json-data.ts';
import type { JsonObject } from './json-data.ts';
import { DRAFT_LIMITS } from './phase2-draft.ts';
import type { CollectionDeclaration } from './phase2-draft.ts';

const MAX_SCHEMA_BYTES = 16 * 1024;
const MAX_CACHED = 128;
const MAX_REPORTED_ERRORS = 5;

export interface CompiledCollection {
  /** Largest record body in canonical bytes. */
  readonly maxRecordBytes: number;
  /** Top-level property schemas by name. */
  readonly properties: ReadonlyMap<string, JsonObject>;
  readonly required: readonly string[];
  /** `undefined` when valid, else short messages (no values). */
  check(value: unknown): string[] | undefined;
}

export class CollectionSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CollectionSchemaError';
  }
}

let ajv: Ajv2020 | undefined;
const cache = new Map<string, CompiledCollection>();

function compiler(): Ajv2020 {
  // Like host schemas: 2020-12 annotations are allowed, formats are annotations, no schema is
  // registered globally (an author `$id` cannot shadow another).
  ajv ??= new Ajv2020({
    strict: false,
    validateFormats: false,
    addUsedSchema: false,
    allErrors: false,
  });
  return ajv;
}

/**
 * Compiles (or returns the cached) collection declaration.
 *
 * @throws {CollectionSchemaError} when the declaration is unusable
 */
export function compileCollection(declaration: CollectionDeclaration): CompiledCollection {
  const text = canonicalize(declaration);
  const cached = cache.get(text);
  if (cached) return cached;
  if (text.length > MAX_SCHEMA_BYTES) throw new CollectionSchemaError('schema too large');
  const { record } = declaration;
  if (record['type'] !== 'object' || record['additionalProperties'] !== false) {
    throw new CollectionSchemaError(
      'record schema must be type object with additionalProperties false',
    );
  }
  let validate: ValidateFunction;
  try {
    validate = compiler().compile(record);
  } catch (error) {
    throw new CollectionSchemaError(
      `record schema does not compile (${error instanceof Error ? error.message : 'error'})`,
    );
  }
  const rawProperties = isJsonObject(record['properties']) ? record['properties'] : {};
  const properties = new Map<string, JsonObject>();
  for (const [name, schema] of Object.entries(rawProperties)) {
    if (isJsonObject(schema)) properties.set(name, schema);
  }
  const required = Array.isArray(record['required'])
    ? record['required'].filter((name): name is string => typeof name === 'string')
    : [];
  const compiled: CompiledCollection = {
    maxRecordBytes: Math.min(
      declaration.maxRecordBytes ?? DRAFT_LIMITS.defaultMaxRecordBytes,
      DRAFT_LIMITS.maxRecordBytes,
    ),
    properties,
    required,
    check(value) {
      if (validate(value)) return undefined;
      return (validate.errors ?? [])
        .slice(0, MAX_REPORTED_ERRORS)
        .map((error) => `${error.instancePath || '/'}: ${error.message ?? error.keyword}`);
    },
  };
  if (cache.size >= MAX_CACHED) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(text, compiled);
  return compiled;
}

/** JSON Schema `type` names a property schema allows (`[]`: unconstrained). */
export function schemaTypes(schema: JsonObject): readonly string[] {
  const type = schema['type'];
  if (typeof type === 'string') return [type];
  if (Array.isArray(type)) return type.filter((t): t is string => typeof t === 'string');
  if (Object.hasOwn(schema, 'const')) {
    const value = schema['const'];
    return [value === null ? 'null' : typeof value];
  }
  return [];
}
