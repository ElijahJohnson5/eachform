/**
 * The small part of JSON Schema the plan checker reads: property lookup along a dotted path
 * (following `$ref`s into the same document's `$defs`, array `items`, and `anyOf`/`oneOf`
 * branches) and the set of JSON types a schema admits. Anything it cannot read is `unknown`, which
 * the checker treats as "cannot prove a mismatch", never as a pass for a missing field.
 */

/** A JSON type, plus `integer`. */
export type JsonType = 'string' | 'number' | 'integer' | 'boolean' | 'null' | 'object' | 'array';

type Schema = Readonly<Record<string, unknown>>;

function isSchema(value: unknown): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Follows a local `$ref` (`#/$defs/x`) against `root`; other schemas pass through. */
function deref(schema: unknown, root: unknown, depth = 0): Schema | undefined {
  if (!isSchema(schema)) return undefined;
  const ref = schema['$ref'];
  if (typeof ref !== 'string' || depth > 16) return schema;
  if (!ref.startsWith('#/')) return undefined;
  let target: unknown = root;
  for (const segment of ref.slice(2).split('/')) {
    target = isSchema(target)
      ? target[segment.replaceAll('~1', '/').replaceAll('~0', '~')]
      : undefined;
  }
  return deref(target, root, depth + 1);
}

/** The branches of a union (`anyOf`/`oneOf`), or the schema itself. */
function branches(schema: Schema, root: unknown): Schema[] {
  const union = schema['anyOf'] ?? schema['oneOf'];
  if (!Array.isArray(union)) return [schema];
  return union.flatMap((branch) => {
    const resolved = deref(branch, root);
    return resolved ? branches(resolved, root) : [];
  });
}

/** One object member's schema, or `undefined` when no branch declares it. */
function member(schema: Schema, name: string, root: unknown): Schema | undefined {
  for (const branch of branches(schema, root)) {
    const properties = branch['properties'];
    if (isSchema(properties) && Object.hasOwn(properties, name)) {
      return deref(properties[name], root);
    }
  }
  return undefined;
}

/** The schema at a dotted path (`items`, `customer.name`) from `schema`, if declared. */
export function schemaAt(
  schema: unknown,
  path: string,
  root: unknown = schema,
): Schema | undefined {
  let current = deref(schema, root);
  for (const segment of path.split('.')) {
    if (!current) return undefined;
    current = member(current, segment, root);
  }
  return current;
}

/** The element schema of an array schema, if it is one. */
export function itemsOf(schema: Schema, root: unknown): Schema | undefined {
  for (const branch of branches(schema, root)) {
    if (branch['type'] === 'array' || Array.isArray(branch['type'])) {
      const items = deref(branch['items'], root);
      if (items) return items;
    }
  }
  return undefined;
}

/** Whether a member of the object schema is required (in every branch that declares it). */
export function isRequired(schema: unknown, path: string, root: unknown = schema): boolean {
  const segments = path.split('.');
  let current = deref(schema, root);
  for (const segment of segments) {
    if (!current) return false;
    const declaring = branches(current, root).filter((branch) => {
      const properties = branch['properties'];
      return isSchema(properties) && Object.hasOwn(properties, segment);
    });
    const required = declaring.every((branch) => {
      const list = branch['required'];
      return Array.isArray(list) && list.includes(segment);
    });
    if (declaring.length === 0 || !required) return false;
    current = member(current, segment, root);
  }
  return true;
}

const JSON_TYPES: ReadonlySet<string> = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'null',
  'object',
  'array',
]);

function isJsonType(value: unknown): value is JsonType {
  return typeof value === 'string' && JSON_TYPES.has(value);
}

function typeOfValue(value: unknown): JsonType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  return 'object';
}

/** The JSON types a schema admits, or `undefined` when it does not say (anything goes). */
export function typesOf(
  schema: unknown,
  root: unknown = schema,
): ReadonlySet<JsonType> | undefined {
  const resolved = deref(schema, root);
  if (!resolved) return undefined;
  const out = new Set<JsonType>();
  for (const branch of branches(resolved, root)) {
    const type = branch['type'];
    if (isJsonType(type)) {
      out.add(type);
    } else if (Array.isArray(type)) {
      for (const t of type) if (isJsonType(t)) out.add(t);
    } else if (Object.hasOwn(branch, 'const')) {
      out.add(typeOfValue(branch['const']));
    } else if (Array.isArray(branch['enum'])) {
      for (const v of branch['enum']) out.add(typeOfValue(v));
    } else {
      return undefined;
    }
  }
  return out;
}

/** The allowed values of an `enum`/`const` schema, if it is one. */
export function allowedValues(
  schema: unknown,
  root: unknown = schema,
): readonly unknown[] | undefined {
  const resolved = deref(schema, root);
  if (!resolved) return undefined;
  const values: unknown[] = [];
  for (const branch of branches(resolved, root)) {
    if (Object.hasOwn(branch, 'const')) values.push(branch['const']);
    else if (Array.isArray(branch['enum'])) values.push(...branch['enum']);
    else if (branch['type'] === 'null') values.push(null);
    else return undefined;
  }
  return values;
}

/** Whether a value of type `from` fits a schema admitting `to` (`integer` fits `number`). */
export function fits(
  from: ReadonlySet<JsonType> | undefined,
  to: ReadonlySet<JsonType> | undefined,
): boolean {
  if (to === undefined) return true;
  if (from === undefined) return false;
  for (const type of from) {
    if (to.has(type)) continue;
    if (type === 'integer' && to.has('number')) continue;
    return false;
  }
  return true;
}

/** The JSON type of a literal. */
export function literalType(value: unknown): ReadonlySet<JsonType> {
  return new Set([typeOfValue(value)]);
}

/** Top-level property names of an object schema (every branch). */
export function propertyNames(schema: unknown, root: unknown = schema): string[] {
  const resolved = deref(schema, root);
  if (!resolved) return [];
  const names = new Set<string>();
  for (const branch of branches(resolved, root)) {
    const properties = branch['properties'];
    if (isSchema(properties)) for (const name of Object.keys(properties)) names.add(name);
  }
  return [...names].toSorted();
}

/** Whether an object schema is closed (`additionalProperties: false` in every branch). */
export function isClosed(schema: unknown, root: unknown = schema): boolean {
  const resolved = deref(schema, root);
  if (!resolved) return false;
  return branches(resolved, root).every((branch) => branch['additionalProperties'] === false);
}

/** Required top-level members of an object schema. */
export function requiredNames(schema: unknown, root: unknown = schema): string[] {
  return propertyNames(schema, root).filter((name) => isRequired(schema, name, root));
}

const codePoints = (value: string): number => Array.from(value).length;

/**
 * Why `value` is not a value of the record field schema `schema` (`feature-storage` subset:
 * `type`, `const`, `enum`, string lengths in code points, numeric bounds and `multipleOf`), or
 * `undefined` when it is one. The first problem only.
 */
export function literalProblem(value: unknown, schema: unknown): string | undefined {
  if (!isSchema(schema)) return 'the field has no schema';
  const type = schema['type'];
  const actual = typeOfValue(value);
  if (!(type === actual || (type === 'number' && actual === 'integer'))) {
    return `the field takes ${String(type)}, not ${actual}`;
  }
  if (Object.hasOwn(schema, 'const') && schema['const'] !== value) {
    return `the field only holds ${JSON.stringify(schema['const'])}`;
  }
  const values = schema['enum'];
  if (Array.isArray(values) && !values.includes(value)) {
    return `it is not one of ${values.map((v) => JSON.stringify(v)).join(', ')}`;
  }
  const bound = (name: string): number | undefined => {
    const limit = schema[name];
    return typeof limit === 'number' ? limit : undefined;
  };
  if (typeof value === 'string') {
    const length = codePoints(value);
    const min = bound('minLength');
    const max = bound('maxLength');
    if (min !== undefined && length < min) return `it is shorter than ${min} characters`;
    if (max !== undefined && length > max) return `it is longer than ${max} characters`;
  }
  if (typeof value === 'number') {
    const minimum = bound('minimum');
    const maximum = bound('maximum');
    const above = bound('exclusiveMinimum');
    const below = bound('exclusiveMaximum');
    const step = bound('multipleOf');
    if (minimum !== undefined && value < minimum) return `it is less than ${minimum}`;
    if (maximum !== undefined && value > maximum) return `it is more than ${maximum}`;
    if (above !== undefined && value <= above) return `it is not more than ${above}`;
    if (below !== undefined && value >= below) return `it is not less than ${below}`;
    if (step !== undefined && !Number.isInteger(value / step)) {
      return `it is not a multiple of ${step}`;
    }
  }
  return undefined;
}

/** The values a record field schema takes, in a few words (for diagnostics). */
export function describeField(schema: unknown): string {
  if (!isSchema(schema)) return 'no value';
  if (Object.hasOwn(schema, 'const')) return `only ${JSON.stringify(schema['const'])}`;
  const values = schema['enum'];
  if (Array.isArray(values)) return `one of ${values.map((v) => JSON.stringify(v)).join(', ')}`;
  const type = String(schema['type']);
  const limits: string[] = [];
  const add = (name: string, label: string): void => {
    const limit = schema[name];
    if (typeof limit === 'number') limits.push(`${label} ${limit}`);
  };
  if (type === 'string') {
    add('minLength', 'at least');
    add('maxLength', 'at most');
    return limits.length > 0 ? `a string of ${limits.join(' and ')} characters` : 'a string';
  }
  if (type === 'number' || type === 'integer') {
    add('minimum', 'at least');
    add('maximum', 'at most');
    add('exclusiveMinimum', 'above');
    add('exclusiveMaximum', 'below');
    add('multipleOf', 'a multiple of');
    const noun = type === 'integer' ? 'an integer' : 'a number';
    return limits.length > 0 ? `${noun} ${limits.join(', ')}` : noun;
  }
  return `a ${type}`;
}
