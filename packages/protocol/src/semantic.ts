import { canonicalBytes } from './canonical.ts';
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

/** Most nodes in one UI tree. */
export const MAX_UI_TREE_NODES = 200;
/** Deepest node in a UI tree; the root is depth 1. */
export const MAX_UI_TREE_DEPTH = 12;
/** Deepest condition nesting in a `when` test; the test itself is depth 1. */
export const MAX_CONDITION_DEPTH = 4;
/** Largest canonical (RFC 8785) size of a UI tree embedded in a slot resolution or response. */
export const MAX_UI_TREE_BYTES: number = 16 * 1024;

const NODE_CHILDREN = ['then', 'else'] as const;

function checkExpression(expression: unknown, dataKeys: JsonObject): void {
  if (!isObject(expression)) return;
  const path = expression['bind'];
  if (typeof path !== 'string') return;
  const [root, key] = path.split('.');
  if (root === 'data' && !has(dataKeys, key)) {
    throw new Error(`binding \`${path}\` names undeclared data key \`${String(key)}\``);
  }
}

function checkCondition(condition: unknown, depth: number, dataKeys: JsonObject): void {
  if (depth > MAX_CONDITION_DEPTH) {
    throw new Error(`condition nesting exceeds ${MAX_CONDITION_DEPTH}`);
  }
  if (!isObject(condition)) return;
  for (const [operator, operand] of Object.entries(condition)) {
    if (operator === 'not') {
      checkCondition(operand, depth + 1, dataKeys);
    } else if (operator === 'all' || operator === 'any') {
      for (const item of Array.isArray(operand) ? (operand as unknown[]) : []) {
        checkCondition(item, depth + 1, dataKeys);
      }
    } else if (operator === 'truthy') {
      checkExpression(operand, dataKeys);
    } else {
      for (const item of Array.isArray(operand) ? (operand as unknown[]) : []) {
        checkExpression(item, dataKeys);
      }
    }
  }
}

/**
 * Checks a schema-valid `ui-tree`: node count, node depth, condition depth and that every
 * `data.<key>` binding names a declared data key.
 */
function checkUiTree(tree: unknown): void {
  const dataKeys = object(tree, 'data');
  let count = 0;
  const visit = (node: unknown, depth: number): void => {
    count += 1;
    if (count > MAX_UI_TREE_NODES) throw new Error(`more than ${MAX_UI_TREE_NODES} nodes`);
    if (depth > MAX_UI_TREE_DEPTH) throw new Error(`node depth exceeds ${MAX_UI_TREE_DEPTH}`);
    if (!isObject(node)) return;
    checkExpression(node['value'], dataKeys);
    const items = node['items'];
    for (const item of Array.isArray(items) ? (items as unknown[]) : []) {
      if (isObject(item)) checkExpression(item['value'], dataKeys);
    }
    if (node['type'] === 'when') checkCondition(node['test'], 1, dataKeys);
    const children = node['children'];
    for (const child of Array.isArray(children) ? (children as unknown[]) : []) {
      visit(child, depth + 1);
    }
    for (const field of NODE_CHILDREN) {
      if (Object.hasOwn(node, field)) visit(node[field], depth + 1);
    }
  };
  visit(isObject(tree) ? tree['root'] : undefined, 1);
}

/** Panels in a slot resolution or slot response; `resources` compares resource names too. */
function checkPanels(document: unknown, resources: boolean): void {
  const panels = isObject(document) ? document['panels'] : undefined;
  const seen = new Set<string>();
  for (const [index, panel] of (Array.isArray(panels) ? (panels as unknown[]) : []).entries()) {
    if (!isObject(panel)) continue;
    const id = `${String(panel['feature'])}/${String(panel['panelId'])}`;
    if (seen.has(id)) throw new Error(`panels[${index}]: duplicate panel ${id}`);
    seen.add(id);
    const tree = panel['tree'];
    try {
      checkUiTree(tree);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`panels[${index}].tree: ${detail}`, { cause: error });
    }
    if (canonicalBytes(tree).length > MAX_UI_TREE_BYTES) {
      throw new Error(`panels[${index}].tree is larger than ${MAX_UI_TREE_BYTES} bytes`);
    }
    const declared = object(tree, 'data');
    const data = object(panel, 'data');
    const declaredKeys = Object.keys(declared).toSorted();
    if (declaredKeys.join('\n') !== Object.keys(data).toSorted().join('\n')) {
      throw new Error(`panels[${index}].data keys differ from the tree's data keys`);
    }
    if (!resources) continue;
    for (const key of declaredKeys) {
      const template = declared[key];
      const request = data[key];
      const expected = isObject(template) ? template['resource'] : undefined;
      if (!isObject(request) || request['resource'] !== expected) {
        throw new Error(`panels[${index}].data.${key} is not a call to ${String(expected)}`);
      }
    }
  }
}

function checkLocalInstallationConfig(config: unknown): void {
  const features = object(config, 'features');
  const installations = isObject(config) ? config['installations'] : undefined;
  const seen = new Set<string>();
  const list = Array.isArray(installations) ? (installations as unknown[]) : [];
  for (const [index, installation] of list.entries()) {
    if (!isObject(installation)) continue;
    const feature = installation['feature'];
    if (!has(features, feature)) {
      throw new Error(`installations[${index}].feature \`${String(feature)}\` is not in features`);
    }
    // Both members are pattern-restricted ASCII without spaces, so a space separates them.
    const id = `${String(installation['tenantId'])} ${String(feature)}`;
    if (seen.has(id)) throw new Error(`installations[${index}]: duplicate installation ${id}`);
    seen.add(id);
  }
}

/** Field types an index may name. */
const INDEXABLE_TYPES: ReadonlySet<unknown> = new Set(['string', 'integer', 'boolean']);

/**
 * Every `required` entry of a record or field schema, and of the schemas nested in it, names one
 * of its `properties`.
 */
function checkRequiredFields(schema: unknown, path: string): void {
  if (!isObject(schema)) return;
  const properties = isObject(schema['properties']) ? schema['properties'] : undefined;
  const required = schema['required'];
  for (const field of Array.isArray(required) ? (required as unknown[]) : []) {
    if (properties === undefined || !has(properties, field)) {
      throw new Error(`${path}.required: \`${String(field)}\` is not a property`);
    }
  }
  for (const [name, property] of Object.entries(properties ?? {})) {
    checkRequiredFields(property, `${path}.properties.${name}`);
  }
  if (Object.hasOwn(schema, 'items')) checkRequiredFields(schema['items'], `${path}.items`);
}

/**
 * Checks a schema-valid `feature-storage`: `required` names declared properties at every level,
 * and indexes name top-level scalar properties.
 */
function checkFeatureStorage(storage: unknown): void {
  for (const [name, collection] of Object.entries(object(storage, 'collections'))) {
    const record = isObject(collection) ? collection['record'] : undefined;
    checkRequiredFields(record, `collections.${name}.record`);
    const properties = object(record, 'properties');
    const indexes = isObject(collection) ? collection['indexes'] : undefined;
    for (const field of Array.isArray(indexes) ? (indexes as unknown[]) : []) {
      const schema = has(properties, field) ? properties[String(field)] : undefined;
      if (!isObject(schema)) {
        throw new Error(`collections.${name}.indexes: \`${String(field)}\` is not a property`);
      }
      if (!INDEXABLE_TYPES.has(schema['type'])) {
        throw new Error(
          `collections.${name}.indexes: \`${String(field)}\` is a ${String(schema['type'])}, not a string, integer or boolean`,
        );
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
    else if (name === 'ui-tree') checkUiTree(value);
    else if (name === 'slot-resolution') checkPanels(value, true);
    else if (name === 'slot-response') checkPanels(value, false);
    else if (name === 'local-installation-config') checkLocalInstallationConfig(value);
    else if (name === 'feature-storage') checkFeatureStorage(value);
  } catch (error) {
    throw new ProtocolError('semantic', error instanceof Error ? error.message : String(error));
  }
}
