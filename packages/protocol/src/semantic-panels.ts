// Semantic checks of the panels in slot and page documents (resolutions and responses) and of
// navigation resolutions; the Rust side is crates/protocol/src/semantic/panels.rs.

import { canonicalBytes, canonicalize } from './canonical.ts';
import { checkTreeStorage } from './compat.ts';
import { isCalendarDate } from './field-values-dates.ts';
import type { FeatureStorage, UiTree } from './generated/types.ts';
import { checkPanelBoards } from './semantic-board.ts';
import { isObject, object } from './semantic-json.ts';
import type { JsonObject } from './semantic-json.ts';
import { checkPageTrail } from './semantic-pages.ts';
import { checkAggregateResult } from './semantic-summary.ts';
import {
  DEFAULT_QUERY_LIMIT,
  MAX_UI_TREE_BYTES,
  NODE_CHILDREN,
  bindPath,
  checkFeatureRecord,
  checkUiTree,
  list,
} from './semantic-tree.ts';
import { checkResolvedSteps, stepActions } from './sequence.ts';
import { validateSchema } from './validate.ts';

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
  const now = panel['now'];
  if (isObject(now) && !isCalendarDate(now['today'])) {
    throw new Error(`${at}.now.today is not a calendar date`);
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
  if (kind === 'response') {
    checkResponseData(data, records, queries, at);
    try {
      checkPanelBoards(panel, tree);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${at}: ${detail}`, { cause: error });
    }
  }
  if (kind === 'resolution') checkResolution(panel, tree, sources, records, queries, at);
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
    const aggregate = query?.['aggregate'];
    if (isObject(aggregate)) {
      checkAggregateResult(aggregate, value, `${at}.data.${key}`);
    } else if (query !== undefined) {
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
export const optionalObject = (value: JsonObject, key: string): JsonObject => {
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
export function checkPanels(document: unknown, kind: PanelKind): void {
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
export function checkSinglePanel(document: unknown, kind: PanelKind): void {
  const panel = isObject(document) ? document['panel'] : undefined;
  if (isObject(panel)) checkPanel(panel, 'panel', kind);
}

/** Navigation entries: unique (feature, page) and unique slugs. */
export function checkNavigationResolution(document: unknown): void {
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
export function checkPage(document: unknown, kind: PanelKind): void {
  const page = isObject(document) ? document['page'] : undefined;
  if (!isObject(page)) return;
  // Its place among the feature's pages (ADR-0039).
  checkPageTrail(page);
  if (isObject(page['panel'])) checkPanel(page['panel'], 'page.panel', kind);
}
