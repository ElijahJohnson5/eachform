import { ProtocolError } from './errors.ts';
import type { DocumentName } from './generated/schemas.ts';

// Cross-reference checks JSON Schema cannot express. Run only on schema-valid values; mirrors
// crates/protocol/src/semantic.rs.

type JsonObject = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function object(value: unknown, key: string): JsonObject {
  const member = isObject(value) ? value[key] : undefined;
  if (!isObject(member)) throw new Error(`missing object \`${key}\``);
  return member;
}

function has(record: JsonObject, key: unknown): boolean {
  return typeof key === 'string' && Object.hasOwn(record, key);
}

const BUNDLE_SECTIONS: readonly (readonly [string, readonly string[]])[] = [
  ['slots', ['context']],
  ['resources', ['input', 'output']],
  ['actions', ['input', 'output']],
  ['hooks', ['input']],
  ['components', ['props']],
];

function checkContractBundle(bundle: unknown): void {
  const schemas = object(bundle, 'schemas');
  const permissions = object(bundle, 'permissions');
  for (const [section, schemaFields] of BUNDLE_SECTIONS) {
    for (const [name, primitive] of Object.entries(object(bundle, section))) {
      const definition = isObject(primitive) ? primitive : {};
      for (const field of schemaFields) {
        const key = definition[field];
        if (!has(schemas, key)) {
          throw new Error(
            `${section}.${name}.${field} references unknown schema \`${String(key)}\``,
          );
        }
      }
      const required = definition['permissions'];
      for (const permission of Array.isArray(required) ? (required as unknown[]) : []) {
        if (!has(permissions, permission)) {
          throw new Error(
            `${section}.${name}.permissions references undeclared permission \`${String(permission)}\``,
          );
        }
      }
    }
  }
}

function checkFeatureManifest(manifest: unknown): void {
  const requires = object(manifest, 'requires');
  const ui = object(manifest, 'ui');
  const logic = object(manifest, 'logic');
  if (Object.keys(ui).length === 0 && Object.keys(logic).length === 0) {
    throw new Error('a feature needs at least one ui or logic entry');
  }
  for (const [field, section] of [
    ['ui', 'slots'],
    ['logic', 'hooks'],
  ] as const) {
    const required = object(requires, section);
    for (const name of Object.keys(object(manifest, field))) {
      if (!has(required, name)) {
        throw new Error(`${field}.${name} is not listed in requires.${section}`);
      }
    }
  }
}

/**
 * Runs the semantic checks for `name` on a schema-valid value.
 *
 * @throws {ProtocolError} stage `semantic`
 */
export function checkSemantics(name: DocumentName, value: unknown): void {
  try {
    if (name === 'contract-bundle') checkContractBundle(value);
    else if (name === 'feature-manifest') checkFeatureManifest(value);
  } catch (error) {
    throw new ProtocolError('semantic', error instanceof Error ? error.message : String(error));
  }
}
