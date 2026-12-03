import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv/dist/2020.js';

import { NotJsonError, isJsonObject, toJsonData } from './json-data.ts';
import type { JsonObject } from './json-data.ts';
import { SchemaReferenceError, bundleProtocolReferences } from './protocol-refs.ts';
import { convertZodSchema, isZodSchema } from './zod.ts';
import type { SchemaDirection, SchemaWarning, ZodSchemaLike } from './zod.ts';

/** A JSON Schema (draft 2020-12) object. `$schema`, if present, must name 2020-12. */
export interface JsonSchemaObject {
  readonly [keyword: string]: unknown;
}

declare const valueType: unique symbol;

/** A raw JSON Schema tagged with the TypeScript type of the values it describes. */
export interface TypedJsonSchema<T> extends JsonSchemaObject {
  readonly [valueType]?: T;
}

/** `{ a: X } & { b?: Y }` as one object type, for readable hovers. */
type Simplify<T> = { [K in keyof T]: T[K] } & {};

type RequiredKeys<S> = S extends { readonly required: readonly (infer R)[] } ? R : never;

type FromObject<S> = S extends { readonly properties: infer P }
  ? Simplify<
      { -readonly [K in keyof P & RequiredKeys<S>]: FromJsonSchema<P[K]> } & {
        -readonly [K in Exclude<keyof P, RequiredKeys<S>>]?: FromJsonSchema<P[K]>;
      }
    >
  : Record<string, unknown>;

type FromType<T, S> = T extends 'string'
  ? string
  : T extends 'integer' | 'number'
    ? number
    : T extends 'boolean'
      ? boolean
      : T extends 'null'
        ? null
        : T extends 'array'
          ? S extends { readonly items: infer I }
            ? FromJsonSchema<I>[]
            : unknown[]
          : T extends 'object'
            ? FromObject<S>
            : unknown;

/**
 * The TypeScript type of the values a JSON Schema literal (`as const`, or passed straight to
 * {@link jsonSchema}) accepts, for the common subset: `type` (one or a list), `properties` with
 * `required`, `items`, `enum`, `const`, `anyOf`/`oneOf`. Anything else (`$ref`, `allOf`,
 * conditionals) is `unknown`, never a guess. Validation always uses the schema itself.
 */
export type FromJsonSchema<S> = S extends { readonly const: infer C }
  ? C
  : S extends { readonly enum: readonly (infer E)[] }
    ? E
    : S extends { readonly anyOf: readonly (infer A)[] }
      ? FromJsonSchema<A>
      : S extends { readonly oneOf: readonly (infer A)[] }
        ? FromJsonSchema<A>
        : S extends { readonly type: readonly (infer T)[] }
          ? FromType<T, S>
          : S extends { readonly type: infer T }
            ? FromType<T, S>
            : unknown;

/**
 * Types a raw JSON Schema, so resolvers and guard calls are typed. Without a type argument the
 * type is inferred from the schema literal ({@link FromJsonSchema}), so it is written once:
 * `const JobRef = jsonSchema({ type: 'object', required: ['jobId'], properties: { jobId: { type:
 * 'string' } } })` gives `{ jobId: string }`. With one, `jsonSchema<T>(schema)` tags the schema
 * with `T` and the SDK does not check that they agree.
 */
export function jsonSchema<T = never, const S extends JsonSchemaObject = JsonSchemaObject>(
  schema: S,
): TypedJsonSchema<[T] extends [never] ? FromJsonSchema<S> : T> {
  return schema;
}

/** A schema as accepted by registration: raw JSON Schema 2020-12 or a Zod 4 schema. */
export type SchemaSource = JsonSchemaObject | ZodSchemaLike;

/** The TypeScript value type of a schema source (Zod output type, tagged type, or `unknown`). */
export type InferValue<S> = S extends { readonly _zod: unknown; readonly '~standard': infer P }
  ? P extends { readonly types?: infer T }
    ? NonNullable<T> extends { readonly output: infer O }
      ? O
      : unknown
    : unknown
  : S extends TypedJsonSchema<infer T>
    ? T
    : unknown;

/** Thrown at registration when a schema cannot be used. */
export class SchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaError';
  }
}

const SCHEMA_DIALECT = 'https://json-schema.org/draft/2020-12/schema';
const MAX_REPORTED_ERRORS = 5;

// One validator for host schemas. strict: false because 2020-12 treats unknown keywords as
// annotations (as the runtime's validator does). Formats are annotations too. addUsedSchema:
// false keeps a host `$id` from colliding across registrations.
let hostAjv: Ajv2020 | undefined;

function ajv(): Ajv2020 {
  hostAjv ??= new Ajv2020({
    strict: false,
    validateFormats: false,
    addUsedSchema: false,
    allErrors: false,
  });
  return hostAjv;
}

/** A host schema ready for the contract and for validation. */
export interface CompiledSchema {
  /** Plain JSON Schema as exported in the contract bundle. */
  readonly json: JsonObject;
  /** Conversion warnings (Zod only). */
  readonly warnings: readonly SchemaWarning[];
  /** Validates `value`; returns `undefined` when valid, else short error strings (no values). */
  readonly check: (value: unknown) => string[] | undefined;
}

/**
 * Normalizes and compiles a registration schema. Raw JSON Schema is deep-copied as protocol JSON;
 * a Zod schema is converted (see {@link convertZodSchema}).
 *
 * @throws {SchemaError} if the schema is not an object, not 2020-12, has a remote `$ref`, or does
 *   not compile
 */
export function compileSchema(
  source: SchemaSource,
  direction: SchemaDirection,
  label: string,
): CompiledSchema {
  let json: JsonObject;
  let warnings: readonly SchemaWarning[] = [];
  try {
    if (isZodSchema(source)) {
      const converted = convertZodSchema(source, direction);
      warnings = converted.warnings;
      const copy = toJsonData(converted.schema);
      if (!isJsonObject(copy)) throw new SchemaError(`${label}: schema must be an object`);
      json = copy;
    } else {
      const copy = toJsonData(source);
      if (!isJsonObject(copy)) throw new SchemaError(`${label}: schema must be an object`);
      json = copy;
    }
  } catch (error) {
    if (error instanceof SchemaError) throw error;
    if (error instanceof NotJsonError) {
      throw new SchemaError(`${label}: schema is not plain JSON (${error.message})`);
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new SchemaError(`${label}: cannot convert schema (${reason})`);
  }

  const dialect = json['$schema'];
  if (dialect !== undefined && dialect !== SCHEMA_DIALECT) {
    throw new SchemaError(`${label}: $schema must be ${SCHEMA_DIALECT}`);
  }
  try {
    json = bundleProtocolReferences(json);
  } catch (error) {
    if (!(error instanceof SchemaReferenceError)) throw error;
    throw new SchemaError(`${label}${error.message}`);
  }

  let validate: ValidateFunction;
  try {
    validate = ajv().compile(json);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new SchemaError(`${label}: invalid JSON Schema (${reason})`);
  }

  return {
    json,
    warnings,
    check: (value) => {
      if (validate(value)) return undefined;
      return (validate.errors ?? [])
        .slice(0, MAX_REPORTED_ERRORS)
        .map((error) => `${error.instancePath || '/'} ${error.message ?? error.keyword}`);
    },
  };
}
