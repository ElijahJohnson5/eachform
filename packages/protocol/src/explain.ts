/**
 * Readable schema-stage diagnostics for authoring tools: every distinct problem of a document
 * that fails its JSON Schema, each once, at its own JSON Pointer, naming the property for
 * `required` and `additionalProperties`, and with `oneOf`/`anyOf` failures explained by the most
 * relevant alternative instead of every alternative's errors.
 *
 * Wire validation ({@link validateSchema}) stays as it is (first error, bounded output); this is a
 * second, slower pass for inputs a person or model is writing (plans, drafts), run only after
 * validation failed. It never accepts anything the schema rejects: it only explains.
 *
 * Alternatives are chosen generically, never per document: each branch of a failed `oneOf` or
 * `anyOf` is validated on its own, and the branch whose errors sit least at the value itself
 * (missing or unknown members, a wrong type or a wrong discriminating value such as `kind`) wins;
 * ties go to the fewer errors, then to the earlier branch. When every branch fails for the same
 * one reason (only a type, or only one missing member each), the problems merge into one
 * ("must be string, number, boolean or null"; "must have one of 'view', 'views'").
 */

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { AnySchemaObject, ErrorObject, ValidateFunction } from 'ajv/dist/2020.js';

import { DOCUMENTS, SCHEMAS } from './generated/schemas.ts';
import type { DocumentName } from './generated/schemas.ts';

/** One schema problem of a document, for people and authoring tools. */
export interface SchemaProblem {
  /**
   * JSON Pointer of the offending value. For an unknown member (`additionalProperties`) or an
   * invalid member name (`propertyNames`), the member itself.
   */
  readonly pointer: string;
  /** The JSON Schema keyword that failed (`required`, `additionalProperties`, `type`, …). */
  readonly keyword: string;
  /** What is wrong, in JSON Schema terms. */
  readonly message: string;
  /** The member a `required`, `additionalProperties` or `propertyNames` problem is about. */
  readonly property?: string;
  /**
   * What would be accepted instead, in schema order: the members the object takes (`required`,
   * `additionalProperties`), the allowed values (`enum`, `const`), the types (`type`), or the
   * members of which one is needed (merged `required`).
   */
  readonly expected?: readonly string[];
  /** Title of the schema the problem is in (e.g. `NavigationEntry`), when it has one. */
  readonly schemaTitle?: string;
  /** For a `type` problem where an object was expected: the members that object takes. */
  readonly members?: readonly string[];
}

type Schema = Readonly<Record<string, unknown>>;

const isSchema = (value: unknown): value is Schema =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

let ajv: Ajv2020 | undefined;
/** Absolute location (`<schema $id>#<pointer>`) of every schema object, by identity. */
const locations = new Map<object, string>();
const compiled = new Map<string, ValidateFunction | undefined>();

function escape(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

function indexSchemas(node: unknown, base: string, pointer: string): void {
  if (typeof node !== 'object' || node === null) return;
  if (!locations.has(node)) locations.set(node, `${base}#${pointer}`);
  for (const [key, child] of Object.entries(node)) {
    indexSchemas(child, base, `${pointer}/${escape(key)}`);
  }
}

function explainer(): Ajv2020 {
  if (ajv) return ajv;
  // Same options as validation (strict, no format assertions), plus every error and the schema
  // objects they come from (`verbose`), so alternatives can be re-validated one by one. A branch
  // compiled on its own has lost its parent's `type`, so `strictTypes` (a lint of how schemas are
  // written, already enforced when they are compiled for validation) is off here.
  ajv = new Ajv2020({
    strict: true,
    strictTypes: false,
    allErrors: true,
    verbose: true,
    validateFormats: false,
    schemas: SCHEMAS.map((schema): AnySchemaObject => schema),
  });
  for (const schema of SCHEMAS) indexSchemas(schema, schema.$id, '');
  return ajv;
}

function validatorAt(location: string): ValidateFunction | undefined {
  if (compiled.has(location)) return compiled.get(location);
  let validate: ValidateFunction | undefined;
  try {
    validate = explainer().getSchema(location);
  } catch {
    validate = undefined;
  }
  compiled.set(location, validate);
  return validate;
}

/** The errors of `validate` on `value` (a copy: validators are reused recursively). */
function errorsOf(validate: ValidateFunction, value: unknown): ErrorObject[] {
  return validate(value) ? [] : [...(validate.errors ?? [])];
}

function valueAt(root: unknown, pointer: string): unknown {
  if (pointer === '') return root;
  let current: unknown = root;
  for (const raw of pointer.slice(1).split('/')) {
    const segment = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(current)) current = current[Number(segment)];
    else if (isSchema(current)) current = current[segment];
    else return undefined;
  }
  return current;
}

const quote = (name: string): string => `'${name}'`;

function titleOf(schema: unknown): string | undefined {
  return isSchema(schema) && typeof schema['title'] === 'string' ? schema['title'] : undefined;
}

function membersOf(schema: unknown): string[] | undefined {
  const properties = isSchema(schema) ? schema['properties'] : undefined;
  return isSchema(properties) ? Object.keys(properties) : undefined;
}

function param(error: ErrorObject, name: string): unknown {
  const params: Readonly<Record<string, unknown>> = error.params;
  return params[name];
}

function withOptional(problem: {
  pointer: string;
  keyword: string;
  message: string;
  property?: string | undefined;
  expected?: readonly string[] | undefined;
  schemaTitle?: string | undefined;
  members?: readonly string[] | undefined;
}): SchemaProblem {
  return {
    pointer: problem.pointer,
    keyword: problem.keyword,
    message: problem.message,
    ...(problem.property === undefined ? {} : { property: problem.property }),
    ...(problem.expected === undefined ? {} : { expected: problem.expected }),
    ...(problem.schemaTitle === undefined ? {} : { schemaTitle: problem.schemaTitle }),
    ...(problem.members === undefined ? {} : { members: problem.members }),
  };
}

/** One plain (non-combinator) error as a problem, at `prefix` + its instance path. */
function problemOf(error: ErrorObject, prefix: string): SchemaProblem | undefined {
  const at = `${prefix}${error.instancePath}`;
  const schemaTitle = titleOf(error.parentSchema);
  if (error.propertyName !== undefined) {
    // An error inside `propertyNames`: about the member name, not its value.
    return withOptional({
      pointer: `${at}/${escape(error.propertyName)}`,
      keyword: 'propertyNames',
      message: `property name ${quote(error.propertyName)} ${error.message ?? 'is not valid'}`,
      property: error.propertyName,
      schemaTitle,
    });
  }
  switch (error.keyword) {
    case 'propertyNames':
      return undefined; // reported by the errors inside it
    case 'required': {
      const missing = String(param(error, 'missingProperty'));
      return withOptional({
        pointer: at,
        keyword: 'required',
        message: `must have required property ${quote(missing)}`,
        property: missing,
        expected: membersOf(error.parentSchema),
        schemaTitle,
      });
    }
    case 'additionalProperties': {
      const extra = String(param(error, 'additionalProperty'));
      return withOptional({
        pointer: `${at}/${escape(extra)}`,
        keyword: 'additionalProperties',
        message: `must NOT have additional property ${quote(extra)}`,
        property: extra,
        expected: membersOf(error.parentSchema),
        schemaTitle,
      });
    }
    case 'enum': {
      const allowed = param(error, 'allowedValues');
      const values = Array.isArray(allowed) ? allowed.map((v) => JSON.stringify(v)) : [];
      return withOptional({
        pointer: at,
        keyword: 'enum',
        message: `must be one of ${values.join(', ')}`,
        expected: values,
        schemaTitle,
      });
    }
    case 'const': {
      const value = JSON.stringify(param(error, 'allowedValue'));
      return withOptional({
        pointer: at,
        keyword: 'const',
        message: `must be ${value}`,
        expected: [value],
        schemaTitle,
      });
    }
    case 'type': {
      const type = param(error, 'type');
      const types = Array.isArray(type) ? type.map(String) : [String(type)];
      return withOptional({
        pointer: at,
        keyword: 'type',
        message: `must be ${types.join(' or ')}`,
        expected: types,
        schemaTitle,
        members: types.includes('object') ? membersOf(error.parentSchema) : undefined,
      });
    }
    default:
      return withOptional({
        pointer: at,
        keyword: error.keyword,
        message: error.message ?? `fails ${error.keyword}`,
        schemaTitle,
      });
  }
}

/** How far a branch's errors are from fitting the value itself (lower is more relevant). */
function shallowness(errors: readonly ErrorObject[]): number {
  let score = 0;
  for (const error of errors) {
    const depth = error.instancePath === '' ? 0 : error.instancePath.split('/').length - 1;
    if (error.propertyName !== undefined) continue;
    if (depth === 0 && error.keyword !== 'oneOf' && error.keyword !== 'anyOf') score += 1;
    else if (depth === 1 && ['type', 'enum', 'const'].includes(error.keyword)) score += 1;
  }
  return score;
}

const key = (error: ErrorObject, prefix: string): string =>
  JSON.stringify([
    `${prefix}${error.instancePath}`,
    error.keyword,
    error.params,
    error.message,
    error.propertyName,
  ]);

/** A failed `oneOf`/`anyOf`: its branches re-validated one by one, explained by the best. */
function explainUnion(
  error: ErrorObject,
  root: unknown,
  prefix: string,
  depth: number,
): { problems: SchemaProblem[]; branchErrors: ErrorObject[][] } | undefined {
  const location = isSchema(error.parentSchema) ? locations.get(error.parentSchema) : undefined;
  const branches = Array.isArray(error.schema) ? error.schema : undefined;
  if (location === undefined || branches === undefined || depth > 32) return undefined;
  const at = error.instancePath;
  const value = valueAt(root, at);
  const branchErrors: ErrorObject[][] = [];
  for (let index = 0; index < branches.length; index += 1) {
    const validate = validatorAt(`${location}/${error.keyword}/${index}`);
    if (!validate) return undefined;
    branchErrors.push(errorsOf(validate, value));
  }
  const here = `${prefix}${at}`;
  const schemaTitle = titleOf(error.parentSchema);

  // Several branches match (`oneOf` only).
  const passing = param(error, 'passingSchemas');
  if (Array.isArray(passing)) {
    const required = branches.map((branch) =>
      isSchema(branch) && Array.isArray(branch['required']) && branch['required'].length === 1
        ? String(branch['required'][0])
        : undefined,
    );
    if (required.every((name) => name !== undefined)) {
      const names = required.map(String);
      return {
        problems: [
          withOptional({
            pointer: here,
            keyword: 'oneOf',
            message: `must have exactly one of ${names.map(quote).join(', ')}, not several`,
            expected: names,
            schemaTitle,
          }),
        ],
        branchErrors,
      };
    }
    return {
      problems: [
        withOptional({
          pointer: here,
          keyword: 'oneOf',
          message: `matches more than one alternative (${passing.join(', ')})`,
          schemaTitle,
        }),
      ],
      branchErrors,
    };
  }

  // Every branch fails for one reason of the same kind: one merged problem.
  const sole = branchErrors.map((errors) =>
    errors.length === 1 && errors[0]?.instancePath === '' ? errors[0] : undefined,
  );
  if (sole.every((e) => e?.keyword === 'type')) {
    const types = [...new Set(sole.map((e) => (e ? String(param(e, 'type')) : '')))];
    const last = types.length > 1 ? ` or ${String(types.at(-1))}` : '';
    return {
      problems: [
        withOptional({
          pointer: here,
          keyword: 'type',
          message: `must be ${types.slice(0, types.length > 1 ? -1 : undefined).join(', ')}${last}`,
          expected: types,
          schemaTitle,
        }),
      ],
      branchErrors,
    };
  }
  if (sole.every((e) => e?.keyword === 'required')) {
    const names = [...new Set(sole.map((e) => (e ? String(param(e, 'missingProperty')) : '')))];
    if (names.length > 1) {
      return {
        problems: [
          withOptional({
            pointer: here,
            keyword: 'required',
            message: `must have one of ${names.map(quote).join(', ')}`,
            expected: names,
            schemaTitle,
          }),
        ],
        branchErrors,
      };
    }
  }

  // The most relevant branch.
  let best = 0;
  for (const [candidate, errors] of branchErrors.entries()) {
    const current = branchErrors[best] ?? [];
    const better =
      shallowness(errors) < shallowness(current) ||
      (shallowness(errors) === shallowness(current) && errors.length < current.length);
    if (better) best = candidate;
  }
  return {
    problems: explainErrors(branchErrors[best] ?? [], value, here, depth + 1),
    branchErrors,
  };
}

/** Problems for `errors` of a value at `prefix` (`root` is that value). */
function explainErrors(
  errors: readonly ErrorObject[],
  root: unknown,
  prefix: string,
  depth: number,
): SchemaProblem[] {
  const remaining: (ErrorObject | undefined)[] = [...errors];
  const out: SchemaProblem[][] = [];
  // Ajv reports a union's branch errors right before the union's own error: walk backwards, so
  // an outer union takes its branches' errors (inner unions included) out of the list first.
  for (let i = remaining.length - 1; i >= 0; i -= 1) {
    const error = remaining[i];
    if (error === undefined) continue;
    if (error.keyword !== 'oneOf' && error.keyword !== 'anyOf') {
      const problem = problemOf(error, prefix);
      out.push(problem ? [problem] : []);
      continue;
    }
    const union = explainUnion(error, root, prefix, depth);
    if (!union) continue; // its branch errors stay and speak for it
    for (const branch of union.branchErrors) {
      for (const inner of branch) {
        const wanted = key(inner, error.instancePath);
        for (let j = i - 1; j >= 0; j -= 1) {
          const candidate = remaining[j];
          if (candidate !== undefined && key(candidate, '') === wanted) {
            remaining[j] = undefined;
            break;
          }
        }
      }
    }
    out.push(union.problems);
  }
  return out.toReversed().flat();
}

/**
 * Every distinct schema problem of `value` as document `name`, in document order: empty when the
 * value is schema-valid. Explains only; use {@link validateSchema} to validate.
 */
export function explainSchema(name: DocumentName, value: unknown): SchemaProblem[] {
  const validate = validatorAt(DOCUMENTS[name].schemaId);
  if (!validate) return [];
  const seen = new Set<string>();
  return explainErrors(errorsOf(validate, value), value, '', 0).filter((problem) => {
    const id = `${problem.pointer}\n${problem.message}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}
