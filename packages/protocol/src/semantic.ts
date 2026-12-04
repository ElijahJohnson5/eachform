import { canonicalBytes, canonicalize } from './canonical.ts';
import {
  checkArtifactDescriptor,
  checkBuildCompleteRequest,
  checkBuildHeartbeatResponse,
  checkBuildLease,
  checkBuildReport,
  checkBuildStatus,
  checkInstallationIndex,
  checkInstallationSnapshot,
  checkInstallationState,
  checkKeyCertificate,
  checkRuntimeAck,
  checkRuntimeHealth,
  checkRuntimeSyncResponse,
  checkSignedEnvelope,
  checkSigningKey,
  checkSourceBundle,
  checkTrustRoot,
} from './checks.ts';
import { checkTreeStorage } from './compat.ts';
import { ProtocolError } from './errors.ts';
import type { DocumentName } from './generated/schemas.ts';
import type { FeatureStorage, UiTree } from './generated/types.ts';
import {
  checkFormSteps,
  checkProblemSteps,
  checkResolvedSteps,
  checkResponseSteps,
  stepActions,
} from './sequence.ts';
import { validateSchema } from './validate.ts';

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
  // Optional (omitted when empty): checked only when present.
  ['pageSurfaces', ['context']],
];

function checkContractBundle(bundle: unknown): void {
  const schemas = object(bundle, 'schemas');
  const permissions = object(bundle, 'permissions');
  for (const [section, schemaFields] of BUNDLE_SECTIONS) {
    const optional = section === 'pageSurfaces' && !(isObject(bundle) && has(bundle, section));
    for (const [name, primitive] of Object.entries(optional ? {} : object(bundle, section))) {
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
  const pages = isObject(manifest) && isObject(manifest['pages']) ? manifest['pages'] : {};
  if (
    Object.keys(ui).length === 0 &&
    Object.keys(logic).length === 0 &&
    Object.keys(pages).length === 0
  ) {
    throw new Error('a feature needs at least one ui, logic or pages entry');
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
  const surfaces = isObject(requires['pageSurfaces']) ? requires['pageSurfaces'] : {};
  const slugs = new Set<unknown>();
  for (const [id, page] of Object.entries(pages)) {
    const definition = isObject(page) ? page : {};
    if (!has(surfaces, definition['surface'])) {
      throw new Error(
        `pages.${id}.surface \`${String(definition['surface'])}\` is not listed in requires.pageSurfaces`,
      );
    }
    if (slugs.has(definition['slug'])) {
      throw new Error(`pages.${id}.slug \`${String(definition['slug'])}\` is used twice`);
    }
    slugs.add(definition['slug']);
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
/** Most record sources and queries (together) in one UI tree. */
export const MAX_RECORD_SOURCES = 4;
/** A query's `limit` when its tree sets none. */
export const DEFAULT_QUERY_LIMIT = 20;
/** Most forms in one UI tree. */
export const MAX_FORMS = 4;
/** Most fields in one form. */
export const MAX_FORM_FIELDS = 32;
/** Most buttons in one UI tree. */
export const MAX_BUTTONS = 16;
/** Most list elements a renderer renders (the rest are not shown). */
export const MAX_LIST_ITEMS = 100;
/** Largest canonical (RFC 8785) size of a record body (the largest `maxRecordBytes`). */
export const MAX_RECORD_BODY_BYTES: number = 64 * 1024;

const NODE_CHILDREN = ['then', 'else'] as const;

const list = (value: unknown): unknown[] => (Array.isArray(value) ? (value as unknown[]) : []);

function bindPath(expression: unknown): string | undefined {
  if (!isObject(expression)) return undefined;
  const path = expression['bind'];
  return typeof path === 'string' ? path : undefined;
}

/** The fields of the form being walked. */
interface FormScope {
  readonly id: string;
  readonly fields: Set<string>;
}

class TreeWalk {
  count = 0;
  forms = 0;
  buttons = 0;
  readonly triggers = new Set<string>();
  form: FormScope | undefined = undefined;
  inListItem = false;

  readonly data: JsonObject;

  constructor(data: JsonObject) {
    this.data = data;
  }

  /** A `data.<key>` binding names a declared key; `item.*` appears only inside list items. */
  checkExpression(expression: unknown): void {
    const path = bindPath(expression);
    if (path === undefined) return;
    const [root, key] = path.split('.');
    if (root === 'data' && !has(this.data, key)) {
      throw new Error(`binding \`${path}\` names undeclared data key \`${String(key)}\``);
    }
    if (root === 'item' && !this.inListItem) {
      throw new Error(`binding \`${path}\` is outside a list item`);
    }
  }

  checkCondition(condition: unknown, depth: number): void {
    if (depth > MAX_CONDITION_DEPTH) {
      throw new Error(`condition nesting exceeds ${MAX_CONDITION_DEPTH}`);
    }
    if (!isObject(condition)) return;
    for (const [operator, operand] of Object.entries(condition)) {
      if (operator === 'not') {
        this.checkCondition(operand, depth + 1);
      } else if (operator === 'all' || operator === 'any') {
        for (const item of list(operand)) this.checkCondition(item, depth + 1);
      } else if (operator === 'truthy') {
        this.checkExpression(operand);
      } else {
        for (const item of list(operand)) this.checkExpression(item);
      }
    }
  }

  addTrigger(id: unknown): void {
    const key = String(id);
    if (this.triggers.has(key)) throw new Error(`form or button id \`${key}\` is used twice`);
    this.triggers.add(key);
  }

  visit(node: unknown, depth: number): void {
    this.count += 1;
    if (this.count > MAX_UI_TREE_NODES) throw new Error(`more than ${MAX_UI_TREE_NODES} nodes`);
    if (depth > MAX_UI_TREE_DEPTH) throw new Error(`node depth exceeds ${MAX_UI_TREE_DEPTH}`);
    if (!isObject(node)) return;
    this.checkExpression(node['value']);
    for (const item of list(node['items'])) {
      if (isObject(item)) this.checkExpression(item['value']);
    }
    const type = node['type'];
    if (type === 'when') {
      this.checkCondition(node['test'], 1);
    } else if (type === 'form') {
      this.visitForm(node, depth);
      return;
    } else if (type === 'checkbox' || type === 'input' || type === 'select') {
      this.visitField(node);
    } else if (type === 'list') {
      if (this.inListItem) throw new Error('lists cannot nest');
      this.checkExpression(node['items']);
      this.inListItem = true;
      this.visit(node['item'], depth + 1);
      this.inListItem = false;
      return;
    } else if (type === 'link') {
      const context = node['context'];
      for (const value of Object.values(isObject(context) ? context : {})) {
        this.checkExpression(value);
      }
    } else if (type === 'button') {
      if (this.form !== undefined) throw new Error('a button cannot be inside a form');
      if (this.inListItem) throw new Error('a button cannot be inside a list item');
      this.buttons += 1;
      if (this.buttons > MAX_BUTTONS) throw new Error(`more than ${MAX_BUTTONS} buttons`);
      this.addTrigger(node['id']);
      const input = node['input'];
      for (const value of Object.values(isObject(input) ? input : {})) this.checkExpression(value);
    }
    for (const child of list(node['children'])) this.visit(child, depth + 1);
    for (const field of NODE_CHILDREN) {
      if (Object.hasOwn(node, field)) this.visit(node[field], depth + 1);
    }
  }

  visitForm(node: JsonObject, depth: number): void {
    if (this.form !== undefined) throw new Error('forms cannot nest');
    if (this.inListItem) throw new Error('a form cannot be inside a list item');
    this.forms += 1;
    if (this.forms > MAX_FORMS) throw new Error(`more than ${MAX_FORMS} forms`);
    const id = String(node['id']);
    this.addTrigger(id);
    const scope: FormScope = { id, fields: new Set() };
    this.form = scope;
    for (const child of list(node['children'])) this.visit(child, depth + 1);
    this.form = undefined;
    const submit = isObject(node['submit']) ? node['submit'] : {};
    if (Object.hasOwn(submit, 'saveRecord') && Object.hasOwn(submit, 'createRecord')) {
      throw new Error(`form \`${id}\` both saves and creates a record`);
    }
    const create = submit['createRecord'];
    const set = isObject(create) && isObject(create['set']) ? create['set'] : {};
    for (const field of Object.keys(set)) {
      if (scope.fields.has(field)) {
        throw new Error(`form \`${id}\` sets \`${field}\`, which is also one of its fields`);
      }
    }
    if (Object.hasOwn(submit, 'saveRecord')) {
      const target = canonicalize(submit['saveRecord']);
      const matches = Object.values(this.data).some(
        (source) =>
          isObject(source) &&
          Object.hasOwn(source, 'record') &&
          canonicalize(source['record']) === target,
      );
      if (!matches) {
        throw new Error(
          `form \`${id}\` saves a record that is not one of the tree's record sources`,
        );
      }
    }
    const action = submit['thenAction'];
    const input = isObject(action) && isObject(action['input']) ? action['input'] : {};
    for (const value of Object.values(input)) this.checkFormBinding(scope, value);
    if (Object.hasOwn(submit, 'steps')) {
      checkFormSteps(this.data, scope, submit, (value) => this.checkFormBinding(scope, value));
    }
  }

  /** A `form.<field>` binding names a field of the form being checked. */
  checkFormBinding(scope: FormScope, value: unknown): void {
    const path = bindPath(value);
    if (path?.startsWith('form.') === true && !scope.fields.has(path.slice('form.'.length))) {
      throw new Error(`form \`${scope.id}\` binds \`${path}\`, which is not one of its fields`);
    }
  }

  visitField(node: JsonObject): void {
    const name = String(node['name']);
    if (this.inListItem) throw new Error(`field \`${name}\` cannot be inside a list item`);
    const form = this.form;
    if (form === undefined) throw new Error(`field \`${name}\` is outside a form`);
    if (form.fields.has(name))
      throw new Error(`form \`${form.id}\` has two fields named \`${name}\``);
    form.fields.add(name);
    if (form.fields.size > MAX_FORM_FIELDS) {
      throw new Error(`form \`${form.id}\` has more than ${MAX_FORM_FIELDS} fields`);
    }
    if (node['type'] === 'select') {
      const values = new Set<unknown>();
      for (const option of list(node['options'])) {
        const value = isObject(option) ? option['value'] : undefined;
        if (values.has(value)) throw new Error(`select \`${name}\` repeats an option value`);
        values.add(value);
      }
      const initial = node['value'];
      if (typeof initial === 'string' && !values.has(initial)) {
        throw new Error(`select \`${name}\` starts with a value that is not an option`);
      }
    }
    const { min, max } = node;
    if (typeof min === 'number' && typeof max === 'number' && min > max) {
      throw new Error(`input \`${name}\` has min > max`);
    }
  }
}

/**
 * Checks a schema-valid `ui-tree`: node count and depth, condition depth, data keys, record
 * sources, forms, fields, lists and buttons (see the schema's description).
 */
function checkUiTree(tree: unknown): void {
  const data = object(tree, 'data');
  const records = Object.values(data).filter(
    (source) =>
      isObject(source) && (Object.hasOwn(source, 'record') || Object.hasOwn(source, 'query')),
  );
  if (records.length > MAX_RECORD_SOURCES) {
    throw new Error(`more than ${MAX_RECORD_SOURCES} record sources and queries`);
  }
  new TreeWalk(data).visit(isObject(tree) ? tree['root'] : undefined, 1);
}

/**
 * Checks a schema-valid `feature-record`: `updatedAt` is not before `createdAt` (the fixed
 * timestamp format orders like its text) and the body is at most 64 KiB in canonical form.
 */
function checkFeatureRecord(record: unknown): void {
  const created = isObject(record) ? String(record['createdAt']) : '';
  const updated = isObject(record) ? String(record['updatedAt']) : '';
  if (updated < created) throw new Error('updatedAt is before createdAt');
  const body = isObject(record) ? record['body'] : null;
  if (canonicalBytes(body).length > MAX_RECORD_BODY_BYTES) {
    throw new Error(`the record body is larger than ${MAX_RECORD_BODY_BYTES} bytes`);
  }
}

/** Whether two JSON values have the same canonical form. */
const same = (a: unknown, b: unknown): boolean => canonicalize(a) === canonicalize(b);

const sameKeys = (a: Iterable<string>, b: Iterable<string>): boolean =>
  [...a].toSorted().join('\n') === [...b].toSorted().join('\n');

/**
 * Which document a panel belongs to: `resolution` (slot-resolution: resource calls, record reads,
 * collections, forms and actions) or `response` (slot-response, submit-response and
 * submit-problem: resource output and records in `data`).
 */
type PanelKind = 'resolution' | 'response';

/** Checks one panel against its tree. */
function checkPanel(panel: JsonObject, at: string, kind: PanelKind): void {
  const tree = panel['tree'];
  try {
    checkUiTree(tree);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${at}.tree: ${detail}`, { cause: error });
  }
  if (canonicalBytes(tree).length > MAX_UI_TREE_BYTES) {
    throw new Error(`${at}.tree is larger than ${MAX_UI_TREE_BYTES} bytes`);
  }
  const sources = object(tree, 'data');
  const records = new Map<string, JsonObject>();
  const queries = new Map<string, JsonObject>();
  for (const [key, source] of Object.entries(sources)) {
    if (isObject(source) && isObject(source['record'])) records.set(key, source['record']);
    if (isObject(source) && isObject(source['query'])) queries.set(key, source['query']);
  }
  const data = object(panel, 'data');
  if (!sameKeys(Object.keys(data), Object.keys(sources))) {
    throw new Error(`${at}.data keys differ from the tree's data keys`);
  }
  if (kind === 'response') checkResponseData(data, records, queries, at);
  else checkResolution(panel, tree, sources, records, queries, at);
}

/** A query's `limit`, or the default when the tree sets none. */
function queryLimit(query: JsonObject): number {
  const limit = query['limit'];
  return typeof limit === 'number' ? limit : DEFAULT_QUERY_LIMIT;
}

/** A `feature-record` (schema and semantic checks). */
function checkRecordValue(value: unknown, at: string): void {
  try {
    validateSchema('feature-record', value);
    checkFeatureRecord(value);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${at} is not a record: ${detail}`, { cause: error });
  }
}

/** `slot-response` data: an object per resource key, `null` or a `feature-record` per record key. */
function checkResponseData(
  data: JsonObject,
  records: ReadonlyMap<string, JsonObject>,
  queries: ReadonlyMap<string, JsonObject>,
  at: string,
): void {
  for (const [key, value] of Object.entries(data)) {
    const query = queries.get(key);
    if (query !== undefined) {
      if (!isObject(value) || !sameKeys(Object.keys(value), ['items', 'truncated'])) {
        throw new Error(`${at}.data.${key} is not a query result ({ items, truncated })`);
      }
      const items = value['items'];
      if (!Array.isArray(items) || typeof value['truncated'] !== 'boolean') {
        throw new Error(`${at}.data.${key} is not a query result ({ items, truncated })`);
      }
      if (items.length > queryLimit(query)) {
        throw new Error(`${at}.data.${key} has more items than the query's limit`);
      }
      for (const [index, item] of items.entries()) {
        checkRecordValue(item, `${at}.data.${key}.items[${index}]`);
      }
    } else if (!records.has(key)) {
      if (!isObject(value)) throw new Error(`${at}.data.${key} is not a resource output object`);
    } else if (value !== null) {
      checkRecordValue(value, `${at}.data.${key}`);
    }
  }
}

/** An optional object member of a resolved panel (omitted when empty). */
const optionalObject = (value: JsonObject, key: string): JsonObject => {
  const member = value[key];
  return isObject(member) ? member : {};
};

/** The forms and buttons of a (semantically valid) tree, in document order. */
function collectTriggers(
  node: unknown,
  forms: Map<string, JsonObject>,
  actions: Set<string>,
): void {
  if (!isObject(node)) return;
  if (node['type'] === 'form') {
    const submit = isObject(node['submit']) ? node['submit'] : {};
    forms.set(String(node['id']), submit);
    const then = submit['thenAction'];
    if (isObject(then)) actions.add(String(then['name']));
    for (const name of stepActions(submit)) actions.add(name);
    return;
  }
  if (node['type'] === 'button') {
    actions.add(String(node['action']));
    return;
  }
  for (const child of list(node['children'])) collectTriggers(child, forms, actions);
  for (const field of [...NODE_CHILDREN, 'item']) collectTriggers(node[field], forms, actions);
}

/**
 * `slot-resolution` panel: requests match the tree's sources; `collections`, `forms` and
 * `actions` are exactly what the tree uses.
 */
function checkResolution(
  panel: JsonObject,
  tree: unknown,
  sources: JsonObject,
  records: ReadonlyMap<string, JsonObject>,
  queries: ReadonlyMap<string, JsonObject>,
  at: string,
): void {
  const data = object(panel, 'data');
  for (const [key, source] of Object.entries(sources)) {
    const request = data[key];
    const locator = records.get(key);
    const template = queries.get(key);
    if (template !== undefined) {
      const query = isObject(request) ? request['query'] : undefined;
      if (!isObject(query)) throw new Error(`${at}.data.${key} is not a query`);
      if (query['collection'] !== template['collection']) {
        throw new Error(`${at}.data.${key} queries another collection than the tree's`);
      }
      if (query['limit'] !== queryLimit(template)) {
        throw new Error(`${at}.data.${key} changes the tree's query limit`);
      }
      const where = isObject(template['where']) ? template['where'] : {};
      const resolved = object(query, 'where');
      if (!sameKeys(Object.keys(resolved), Object.keys(where))) {
        throw new Error(`${at}.data.${key}.where fields differ from the tree's`);
      }
      for (const [field, value] of Object.entries(where)) {
        if (bindPath(value) === undefined && !same(resolved[field], value)) {
          throw new Error(`${at}.data.${key}.where.${field} changes the tree's literal`);
        }
      }
    } else if (locator !== undefined) {
      const record = isObject(request) ? request['record'] : undefined;
      if (!isObject(record)) throw new Error(`${at}.data.${key} is not a record read`);
      if (record['collection'] !== locator['collection']) {
        throw new Error(`${at}.data.${key} reads another collection than the tree's`);
      }
      if (typeof locator['id'] === 'string' && record['id'] !== locator['id']) {
        throw new Error(`${at}.data.${key} changes the tree's literal record id`);
      }
    } else if (
      !isObject(request) ||
      !isObject(source) ||
      request['resource'] !== source['resource']
    ) {
      throw new Error(`${at}.data.${key} is not a call to the tree's resource`);
    }
  }

  const collections = optionalObject(panel, 'collections');
  const named = new Set(
    [...records.values(), ...queries.values()].map((source) => String(source['collection'])),
  );
  const treeForms = new Map<string, JsonObject>();
  const triggered = new Set<string>();
  collectTriggers(isObject(tree) ? tree['root'] : undefined, treeForms, triggered);
  for (const submit of treeForms.values()) {
    const create = submit['createRecord'];
    if (isObject(create)) named.add(String(create['collection']));
  }
  if (!sameKeys(Object.keys(collections), named)) {
    throw new Error(`${at}.collections differ from the tree's record collections`);
  }
  // Schema-valid, so the shapes are the generated types.
  const storage: unknown = { protocol: 1, collections };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the schema stage checked both
  const [issue] = checkTreeStorage(tree as UiTree, storage as FeatureStorage);
  if (issue !== undefined) {
    throw new Error(`${at}: tree and collections differ: ${issue.code} at ${issue.at}`);
  }

  const forms = optionalObject(panel, 'forms');
  if (!sameKeys(Object.keys(forms), treeForms.keys())) {
    throw new Error(`${at}.forms differ from the tree's forms`);
  }
  for (const [id, submit] of treeForms) {
    const resolved = optionalObject(forms, id);
    const target = submit['saveRecord'];
    const saved = resolved['saveRecord'];
    if (isObject(target) !== isObject(saved)) {
      throw new Error(`${at}.forms.${id}.saveRecord differs from the tree's form`);
    }
    if (isObject(target)) {
      const key = [...records].find(
        ([, locator]) => canonicalize(locator) === canonicalize(target),
      );
      const request = key === undefined ? undefined : data[key[0]];
      const read = isObject(request) ? request['record'] : undefined;
      if (read === undefined || canonicalize(read) !== canonicalize(saved)) {
        throw new Error(`${at}.forms.${id}.saveRecord is not the record its source reads`);
      }
    }
    const create = submit['createRecord'];
    const created = resolved['createRecord'];
    if (isObject(create) !== isObject(created)) {
      throw new Error(`${at}.forms.${id}.createRecord differs from the tree's form`);
    }
    if (isObject(create) && isObject(created)) {
      if (created['collection'] !== create['collection']) {
        throw new Error(`${at}.forms.${id}.createRecord creates in another collection`);
      }
      const set = isObject(create['set']) ? create['set'] : {};
      const values = object(created, 'set');
      if (!sameKeys(Object.keys(values), Object.keys(set))) {
        throw new Error(`${at}.forms.${id}.createRecord.set fields differ from the tree's`);
      }
      for (const [field, value] of Object.entries(set)) {
        if (bindPath(value) === undefined && !same(values[field], value)) {
          throw new Error(`${at}.forms.${id}.createRecord.set.${field} changes the tree's literal`);
        }
      }
    }
    const then = submit['thenAction'];
    const action = isObject(then) ? then['name'] : undefined;
    if (resolved['thenAction'] !== action) {
      throw new Error(`${at}.forms.${id}.thenAction differs from the tree's form`);
    }
    checkResolvedSteps(submit, resolved, records, data, `${at}.forms.${id}`);
  }

  const actions = optionalObject(panel, 'actions');
  if (!sameKeys(Object.keys(actions), triggered)) {
    throw new Error(`${at}.actions differ from the actions the tree triggers`);
  }
}

/** Panels in a slot resolution or slot response: unique (feature, panelId), each checked. */
function checkPanels(document: unknown, kind: PanelKind): void {
  const panels = isObject(document) ? document['panels'] : undefined;
  const seen = new Set<string>();
  for (const [index, panel] of list(panels).entries()) {
    if (!isObject(panel)) continue;
    const id = `${String(panel['feature'])}/${String(panel['panelId'])}`;
    if (seen.has(id)) throw new Error(`panels[${index}]: duplicate panel ${id}`);
    seen.add(id);
    checkPanel(panel, `panels[${index}]`, kind);
  }
}

/** The single `panel` of a submit response or problem, when not null. */
function checkSinglePanel(document: unknown, kind: PanelKind): void {
  const panel = isObject(document) ? document['panel'] : undefined;
  if (isObject(panel)) checkPanel(panel, 'panel', kind);
}

/** Navigation entries: unique (feature, page) and unique slugs. */
function checkNavigationResolution(document: unknown): void {
  const entries = isObject(document) ? document['entries'] : undefined;
  const pages = new Set<string>();
  const slugs = new Set<unknown>();
  for (const [index, entry] of list(entries).entries()) {
    if (!isObject(entry)) continue;
    const id = `${String(entry['feature'])}/${String(entry['page'])}`;
    if (pages.has(id)) throw new Error(`entries[${index}]: duplicate page ${id}`);
    pages.add(id);
    if (slugs.has(entry['slug'])) {
      throw new Error(`entries[${index}]: duplicate slug ${String(entry['slug'])}`);
    }
    slugs.add(entry['slug']);
  }
}

/** The panel of a page resolution or page response, when there is a page. */
function checkPage(document: unknown, kind: PanelKind): void {
  const page = isObject(document) ? document['page'] : undefined;
  if (isObject(page) && isObject(page['panel'])) checkPanel(page['panel'], 'page.panel', kind);
}

const CAPABILITY_SCHEMA_ROLES = ['context', 'input', 'output', 'props'] as const;

/**
 * Checks a schema-valid `capability-catalog`: keys are `<kind>:<name>` of their capability,
 * schema references resolve in `schemas`, and relationship targets and diagnostic subjects are
 * capabilities of the catalog.
 */
function checkCapabilityCatalog(catalog: unknown): void {
  const capabilities = object(catalog, 'capabilities');
  const schemas = object(catalog, 'schemas');
  for (const [id, capability] of Object.entries(capabilities)) {
    const definition = isObject(capability) ? capability : {};
    if (id !== `${String(definition['kind'])}:${String(definition['name'])}`) {
      throw new Error(`capabilities.${id} is not keyed by its kind and name`);
    }
    const action = definition['kind'] === 'action';
    const effect = has(definition, 'effect');
    if (effect && !action) {
      throw new Error(`capabilities.${id}.effect: only action capabilities have an effect`);
    }
    if (action && !effect && definition['authorable'] === true) {
      throw new Error(`capabilities.${id} is an authorable action without an effect`);
    }
    const roles = isObject(definition['schemas']) ? definition['schemas'] : {};
    for (const role of CAPABILITY_SCHEMA_ROLES) {
      if (has(roles, role) && !has(schemas, roles[role])) {
        throw new Error(
          `capabilities.${id}.schemas.${role} references unknown schema \`${String(roles[role])}\``,
        );
      }
    }
    for (const [index, relationship] of list(definition['relationships']).entries()) {
      const target = isObject(relationship) ? relationship['target'] : undefined;
      if (target !== undefined && !has(capabilities, target)) {
        throw new Error(
          `capabilities.${id}.relationships[${index}].target \`${JSON.stringify(target)}\` is not a capability`,
        );
      }
    }
  }
  const version = isObject(catalog) ? catalog['catalogVersion'] : undefined;
  const storage = isObject(catalog) ? catalog['storage'] : undefined;
  if ((version === 2) !== isObject(storage)) {
    throw new Error('`storage` is present exactly in catalog version 2');
  }
  for (const surface of Object.keys(isObject(storage) ? object(storage, 'surfaces') : {})) {
    if (!has(capabilities, `pageSurface:${surface}`)) {
      throw new Error(`storage.surfaces.${surface} is not a page surface capability`);
    }
  }
  const diagnostics = isObject(catalog) ? catalog['diagnostics'] : undefined;
  for (const [index, diagnostic] of list(diagnostics).entries()) {
    const subject = isObject(diagnostic) ? diagnostic['capability'] : undefined;
    if (!has(capabilities, subject)) {
      throw new Error(
        `diagnostics[${index}].capability \`${String(subject)}\` is not a capability`,
      );
    }
  }
}

function checkLocalInstallationConfig(config: unknown): void {
  const features = object(config, 'features');
  const installations = isObject(config) ? config['installations'] : undefined;
  const seen = new Set<string>();
  for (const [index, installation] of list(installations).entries()) {
    if (!isObject(installation)) continue;
    const feature = installation['feature'];
    if (!has(features, feature)) {
      throw new Error(`installations[${index}].feature \`${String(feature)}\` is not in features`);
    }
    // Both members are pattern-restricted ASCII without spaces, so a space separates them.
    const id = `${String(installation['tenantId'])} ${String(feature)}`;
    if (seen.has(id)) throw new Error(`installations[${index}]: duplicate installation ${id}`);
    seen.add(id);
    const granted = list(installation['collections']);
    for (const collection of Object.keys(optionalObject(installation, 'collectionOperations'))) {
      if (!granted.includes(collection)) {
        throw new Error(
          `installations[${index}].collectionOperations.${collection} is not a granted collection`,
        );
      }
    }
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
    const access = isObject(collection) ? collection['access'] : undefined;
    if (isObject(access)) {
      const anchor = access['anchor'];
      const schema = has(properties, anchor) ? properties[String(anchor)] : undefined;
      const required = list(isObject(record) ? record['required'] : undefined);
      if (!isObject(schema) || schema['type'] !== 'string' || !required.includes(anchor)) {
        throw new Error(
          `collections.${name}.access.anchor: \`${String(anchor)}\` is not a required string property`,
        );
      }
    }
  }
}

/**
 * Checks a schema-valid `submit-problem`: `current` exactly with `version_conflict` (409),
 * `errors` only with `invalid_values` (422), `reasons` only with `action_blocked`, and the
 * refreshed panel passes the `slot-response` panel checks.
 */
function checkSubmitProblem(problem: unknown): void {
  const details = isObject(problem) ? problem : {};
  const code = details['code'];
  const status = details['status'];
  const conflict = code === 'version_conflict';
  if (conflict !== Object.hasOwn(details, 'current')) {
    throw new Error('`current` is present exactly with version_conflict');
  }
  if (conflict && status !== 409) throw new Error('version_conflict has status 409');
  if (Object.hasOwn(details, 'errors') && (code !== 'invalid_values' || status !== 422)) {
    throw new Error('`errors` only with invalid_values (422)');
  }
  if (Object.hasOwn(details, 'reasons') && code !== 'action_blocked') {
    throw new Error('`reasons` only with action_blocked');
  }
  checkProblemSteps(details, code);
  checkSinglePanel(problem, 'response');
}

/** A `submit-response`: its panel, and a sequence's steps all succeeded. */
function checkSubmitResponse(response: unknown): void {
  checkResponseSteps(response);
  checkSinglePanel(response, 'response');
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
    else if (name === 'slot-resolution') checkPanels(value, 'resolution');
    else if (name === 'slot-response') checkPanels(value, 'response');
    else if (name === 'local-installation-config') checkLocalInstallationConfig(value);
    else if (name === 'feature-storage') checkFeatureStorage(value);
    else if (name === 'feature-record') checkFeatureRecord(value);
    else if (name === 'submit-response') checkSubmitResponse(value);
    else if (name === 'submit-problem') checkSubmitProblem(value);
    else if (name === 'source-bundle') checkSourceBundle(value);
    else if (name === 'artifact-descriptor') checkArtifactDescriptor(value);
    else if (name === 'build-report') checkBuildReport(value);
    else if (name === 'installation-snapshot') checkInstallationSnapshot(value);
    else if (name === 'installation-index') checkInstallationIndex(value);
    else if (name === 'runtime-ack') checkRuntimeAck(value);
    else if (name === 'runtime-health') checkRuntimeHealth(value);
    else if (name === 'signed-envelope') checkSignedEnvelope(value);
    else if (name === 'key-certificate') checkKeyCertificate(value);
    else if (name === 'trust-root') checkTrustRoot(value);
    else if (name === 'signing-key') checkSigningKey(value);
    else if (name === 'runtime-sync-response') checkRuntimeSyncResponse(value);
    else if (name === 'build-lease') checkBuildLease(value, checkSemantics);
    else if (name === 'build-heartbeat-response') checkBuildHeartbeatResponse(value);
    else if (name === 'build-complete-request') checkBuildCompleteRequest(value, checkSemantics);
    else if (name === 'build-status') checkBuildStatus(value, checkSemantics);
    else if (name === 'installation-state') checkInstallationState(value);
    else if (name === 'navigation-resolution') checkNavigationResolution(value);
    else if (name === 'page-resolution') checkPage(value, 'resolution');
    else if (name === 'page-response') checkPage(value, 'response');
    else if (name === 'capability-catalog') checkCapabilityCatalog(value);
  } catch (error) {
    throw new ProtocolError('semantic', error instanceof Error ? error.message : String(error));
  }
}
