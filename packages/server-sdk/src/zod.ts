/**
 * Zod 4 → JSON Schema (2020-12) conversion with explicit warnings.
 *
 * Zod is an optional peer: this module never imports it. It uses the converter that every Zod 4
 * classic schema carries (`schema['~standard'].jsonSchema`, the Standard JSON Schema interface,
 * zod ≥ 4.2) and falls back to the `toJSONSchema()` instance method. Zod Mini schemas have
 * neither; convert those with `z.toJSONSchema()` and pass the result as raw JSON Schema.
 */

/** Structural type of a Zod 4 schema. The SDK never imports `zod`. */
export interface ZodSchemaLike {
  readonly _zod: { readonly def: { readonly type: string } };
  readonly '~standard': { readonly vendor: string; readonly types?: unknown };
}

/** Category of a construct that JSON Schema cannot express faithfully. */
export type SchemaWarningCode =
  | 'refinement'
  | 'transform'
  | 'non_json_type'
  | 'default_not_applied';

/** A conversion warning. `path` is a JSON Pointer into the generated schema. */
export interface SchemaWarning {
  readonly code: SchemaWarningCode;
  readonly path: string;
  readonly message: string;
}

/** Whether the converted schema validates values the host produces or values it receives. */
export type SchemaDirection = 'input' | 'output';

/** Reads a nested member of an unknown value without assertions; `undefined` if absent. */
function member(value: unknown, ...keys: readonly string[]): unknown {
  let current: unknown = value;
  for (const key of keys) {
    if ((typeof current !== 'object' && typeof current !== 'function') || current === null) {
      return undefined;
    }
    current = Reflect.get(current, key);
  }
  return current;
}

/** `true` if `value` looks like a Zod 4 schema. */
export function isZodSchema(value: unknown): value is ZodSchemaLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    member(value, '_zod', 'def') !== undefined &&
    member(value, '~standard', 'vendor') === 'zod'
  );
}

/** The `_zod.def.type` of a Zod schema, e.g. `string`, `pipe`, `transform`. */
function defType(zodSchema: unknown): unknown {
  return member(zodSchema, '_zod', 'def', 'type');
}

type Converter = (options: Record<string, unknown>) => unknown;

function isConverter(value: unknown): value is Converter {
  return typeof value === 'function';
}

interface ZodCallbackContext {
  readonly zodSchema: unknown;
  readonly path: (string | number)[];
}

function jsonPointer(path: readonly (string | number)[]): string {
  return path
    .map((segment) => `/${String(segment).replaceAll('~', '~0').replaceAll('/', '~1')}`)
    .join('');
}

/**
 * Converts a Zod 4 schema to a JSON Schema 2020-12 object and lists everything that did not
 * convert faithfully.
 *
 * - **Refinements** (`refine`, `superRefine`, `check` with custom logic) are dropped: neither the
 *   SDK nor the runtime enforces them. Enforce them in host code.
 * - **Transforms** (`transform`, `preprocess`) are not applied. For `direction: 'output'` a
 *   transformed value is unrepresentable and treated like a non-JSON type.
 * - **Non-JSON types** (`date`, `bigint`, `map`, `set`, `undefined`, `symbol`, `custom`, ...) are
 *   replaced by `{ "not": {} }`, which matches nothing. Validation of such a field always fails
 *   closed instead of accepting anything.
 * - **Defaults and catch values** stay as `default` annotations but are never applied: the SDK
 *   validates values, it does not parse them.
 *
 * `direction` selects Zod's `io` mode: `'output'` for values the host produces (resource output,
 * hook input), `'input'` for values the host receives (resource input, slot context).
 */
export function convertZodSchema(
  schema: ZodSchemaLike,
  direction: SchemaDirection,
): { schema: unknown; warnings: SchemaWarning[] } {
  const warnings = new Map<string, SchemaWarning>();
  const warn = (code: SchemaWarningCode, path: readonly (string | number)[], message: string) => {
    const pointer = jsonPointer(path);
    warnings.set(`${code} ${pointer}`, { code, path: pointer, message });
  };

  const libraryOptions = {
    unrepresentable: (ctx: ZodCallbackContext) => {
      const type = String(defType(ctx.zodSchema));
      if (type === 'transform') {
        warn('transform', ctx.path, 'transform cannot be represented; the field matches nothing');
      } else {
        warn('non_json_type', ctx.path, `${type} is not a JSON type; the field matches nothing`);
      }
      return { not: {} };
    },
    override: (ctx: ZodCallbackContext) => {
      const type = defType(ctx.zodSchema);
      const checks = member(ctx.zodSchema, '_zod', 'def', 'checks');
      for (const check of Array.isArray(checks) ? (checks as unknown[]) : []) {
        if (member(check, '_zod', 'def', 'check') === 'custom') {
          warn('refinement', ctx.path, 'refinement is not enforced by the SDK or the runtime');
        }
      }
      if (
        type === 'pipe' &&
        (defType(member(ctx.zodSchema, '_zod', 'def', 'in')) === 'transform' ||
          defType(member(ctx.zodSchema, '_zod', 'def', 'out')) === 'transform')
      ) {
        warn(
          'transform',
          ctx.path,
          'transform/preprocess is not applied; raw values are validated',
        );
      }
      if (type === 'default' || type === 'prefault' || type === 'catch') {
        warn('default_not_applied', ctx.path, `${type} value is not applied by validation`);
      }
    },
    cycles: 'ref',
    reused: 'inline',
  };

  const standard = member(schema, '~standard', 'jsonSchema', direction);
  const method = member(schema, 'toJSONSchema');
  let converted: unknown;
  if (isConverter(standard)) {
    converted = standard({ target: 'draft-2020-12', libraryOptions });
  } else if (isConverter(method)) {
    converted = Reflect.apply(method, schema, [
      { target: 'draft-2020-12', io: direction, ...libraryOptions },
    ]);
  } else {
    throw new TypeError(
      'this Zod schema has no JSON Schema converter (Zod Mini?); pass z.toJSONSchema(schema) instead',
    );
  }
  // Strip the non-enumerable `~standard` Zod attaches and anything else that is not plain JSON.
  const plain: unknown = JSON.parse(JSON.stringify(converted));
  return { schema: plain, warnings: [...warnings.values()] };
}
