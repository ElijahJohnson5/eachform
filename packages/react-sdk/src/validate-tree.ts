// UI tree nodes, data sources and the whole tree.

import {
  COLLECTION_NAME_PATTERN,
  COMPONENT_NAME_PATTERN,
  DATA_KEY_PATTERN,
  FIELD_NAME_PATTERN,
  INPUT_FIELD_PATTERN,
  LIMITS,
  MAX_COLUMNS,
  PAGE_SLUG_PATTERN,
  PRIMITIVE_NAME_PATTERN,
  UI_PROTOCOL_VERSION,
} from './protocol.ts';
import type {
  Aggregate,
  DataRequestTemplate,
  DataSource,
  Expression,
  InputValue,
  QueryTemplate,
  SelectOption,
  UiNode,
  UiTree,
} from './protocol.ts';
import {
  ALERT_TONES,
  BADGE_TONES,
  GAPS,
  INPUT_TYPES,
  NODE_TYPES,
  TEXT_TONES,
  actionInput,
  buttonInputValue,
  fieldName,
  fieldValue,
  fieldValues,
  finiteNumber,
  formSubmit,
  keyValueItem,
  locatorKey,
  optionValue,
  recordLocator,
  selectOption,
  triggerId,
} from './validate-actions.ts';
import { boardNode } from './validate-board.ts';
import { formDone } from './validate-done.ts';
import {
  TOP_LEVEL,
  binding,
  condition,
  expression,
  inputValue,
  requiredWhen,
} from './validate-expressions.ts';
import type { NodeContext, TreeScope } from './validate-expressions.ts';
import { kindNode, queryOrder, valueFormat } from './validate-kinds.ts';
import { menuNode } from './validate-menu.ts';
import {
  Invalid,
  bounded,
  boundedMap,
  enumValue,
  isPlainObject,
  keys,
  messageString,
  object,
  patterned,
  unreachable,
} from './validate-primitives.ts';
import type { PlainObject } from './validate-primitives.ts';
import { checkRegionShape } from './validate-region-shape.ts';
import { aggregate, summaryNode } from './validate-summary.ts';

function node(
  value: unknown,
  path: string,
  depth: number,
  scope: TreeScope,
  ctx: NodeContext,
): UiNode {
  if (depth > LIMITS.maxDepth) {
    throw new Invalid('too_deep', path, `trees nest at most ${LIMITS.maxDepth} nodes deep`);
  }
  scope.nodes += 1;
  if (scope.nodes > LIMITS.maxNodes) {
    throw new Invalid('too_many_nodes', path, `trees have at most ${LIMITS.maxNodes} nodes`);
  }
  const raw = object(value, path, 'node');
  const type = enumValue(raw['type'], `${path}/type`, NODE_TYPES);
  const child = (item: unknown, at: string, inner: NodeContext = ctx): UiNode =>
    node(item, at, depth + 1, scope, inner);
  switch (type) {
    case 'stack': {
      keys(raw, path, ['type', 'children'], ['gap']);
      const at = `${path}/children`;
      const children = bounded(raw['children'], at, 'children', LIMITS.maxStackChildren).map(
        (item, i) => child(item, `${at}/${i}`),
      );
      return raw['gap'] === undefined
        ? { type, children }
        : { type, children, gap: enumValue(raw['gap'], `${path}/gap`, GAPS) };
    }
    case 'text': {
      keys(raw, path, ['type', 'value'], ['tone']);
      const text = expression(raw['value'], `${path}/value`, scope, ctx);
      return raw['tone'] === undefined
        ? { type, value: text }
        : { type, value: text, tone: enumValue(raw['tone'], `${path}/tone`, TEXT_TONES) };
    }
    case 'badge': {
      keys(raw, path, ['type', 'value'], ['tone']);
      const text = expression(raw['value'], `${path}/value`, scope, ctx);
      return raw['tone'] === undefined
        ? { type, value: text }
        : { type, value: text, tone: enumValue(raw['tone'], `${path}/tone`, BADGE_TONES) };
    }
    case 'alert': {
      keys(raw, path, ['type', 'tone', 'body'], ['title']);
      const tone = enumValue(raw['tone'], `${path}/tone`, ALERT_TONES);
      // Plain strings, not expressions: an alert's text is fixed by the feature.
      const body = messageString(raw['body'], `${path}/body`);
      return raw['title'] === undefined
        ? { type, tone, body }
        : { type, tone, body, title: messageString(raw['title'], `${path}/title`) };
    }
    case 'keyValue': {
      keys(raw, path, ['type', 'items'], []);
      const at = `${path}/items`;
      const items = bounded(raw['items'], at, 'items', LIMITS.maxKeyValueItems).map((item, i) =>
        keyValueItem(item, `${at}/${i}`, scope, ctx, valueFormat),
      );
      return { type, items };
    }
    case 'when': {
      keys(raw, path, ['type', 'test', 'then'], ['else']);
      // Inside a form a test reads only the fields before it (ADR-0037).
      const reads = ctx.form === null ? 'none' : 'before';
      const test = condition(raw['test'], `${path}/test`, 1, scope, ctx, reads);
      const then = child(raw['then'], `${path}/then`);
      // `then` is the wire name of the branch; these objects are never awaited.
      return raw['else'] === undefined
        ? // oxlint-disable-next-line unicorn/no-thenable
          { type, test, then }
        : // oxlint-disable-next-line unicorn/no-thenable
          { type, test, then, else: child(raw['else'], `${path}/else`) };
    }
    case 'form': {
      if (ctx.form !== null) throw new Invalid('bad_scope', path, 'forms cannot nest');
      if (ctx.inList) throw new Invalid('bad_scope', path, 'forms cannot be inside list items');
      keys(raw, path, ['type', 'id', 'submit', 'children'], ['submitLabel', 'done']);
      const id = triggerId(raw['id'], `${path}/id`, scope);
      scope.forms += 1;
      if (scope.forms > LIMITS.maxForms) {
        throw new Invalid('too_many_items', path, `trees have at most ${LIMITS.maxForms} forms`);
      }
      const at = `${path}/children`;
      const fields = new Set<string>();
      const reads = new Set<string>();
      const inner: NodeContext = { inList: false, form: fields, reads };
      const children = bounded(raw['children'], at, 'children', LIMITS.maxFormChildren).map(
        (item, i) => child(item, `${at}/${i}`, inner),
      );
      for (const field of reads) {
        if (!fields.has(field)) {
          throw new Invalid('bad_scope', at, `form.${field} names no field of this form`);
        }
      }
      const submit = formSubmit(raw['submit'], `${path}/submit`, scope, fields);
      return {
        type,
        id,
        submit,
        children,
        ...(raw['submitLabel'] === undefined
          ? {}
          : { submitLabel: messageString(raw['submitLabel'], `${path}/submitLabel`) }),
        ...(raw['done'] === undefined
          ? {}
          : { done: formDone(raw['done'], `${path}/done`, scope, ctx, fields) }),
      };
    }
    case 'checkbox': {
      keys(raw, path, ['type', 'name', 'label'], ['value', 'requiredWhen']);
      const name = fieldName(raw, path, ctx);
      const label = messageString(raw['label'], `${path}/label`);
      const initial = fieldValue(raw, path, scope, (item, at) => {
        if (typeof item !== 'boolean') throw new Invalid('bad_type', at, 'must be a boolean');
        return item;
      });
      return { type, name, label, ...initial, ...requiredWhen(raw, path, scope, ctx) };
    }
    case 'input': {
      keys(
        raw,
        path,
        ['type', 'name', 'label', 'inputType'],
        ['maxLength', 'min', 'max', 'value', 'requiredWhen'],
      );
      const name = fieldName(raw, path, ctx);
      const rule = requiredWhen(raw, path, scope, ctx);
      const label = messageString(raw['label'], `${path}/label`);
      const inputType = enumValue(raw['inputType'], `${path}/inputType`, INPUT_TYPES);
      if (inputType === 'text') {
        if (raw['min'] !== undefined || raw['max'] !== undefined) {
          throw new Invalid('unknown_key', path, 'min and max apply to number inputs only');
        }
        const initial = fieldValue(raw, path, scope, messageString);
        const maxLength = raw['maxLength'];
        if (maxLength === undefined) return { type, name, label, inputType, ...initial, ...rule };
        if (
          typeof maxLength !== 'number' ||
          !Number.isInteger(maxLength) ||
          maxLength < 1 ||
          maxLength > LIMITS.maxInputLength
        ) {
          throw new Invalid(
            'bad_number',
            `${path}/maxLength`,
            `maxLength is an integer from 1 to ${LIMITS.maxInputLength}`,
          );
        }
        return { type, name, label, inputType, maxLength, ...initial, ...rule };
      }
      if (raw['maxLength'] !== undefined) {
        throw new Invalid('unknown_key', path, 'maxLength applies to text inputs only');
      }
      const initial = fieldValue(raw, path, scope, finiteNumber);
      const min = raw['min'] === undefined ? undefined : finiteNumber(raw['min'], `${path}/min`);
      const max = raw['max'] === undefined ? undefined : finiteNumber(raw['max'], `${path}/max`);
      if (min !== undefined && max !== undefined && min > max) {
        throw new Invalid('bad_number', `${path}/min`, 'min must not exceed max');
      }
      return {
        type,
        name,
        label,
        inputType,
        ...(min === undefined ? {} : { min }),
        ...(max === undefined ? {} : { max }),
        ...initial,
        ...rule,
      };
    }
    case 'select': {
      keys(raw, path, ['type', 'name', 'label', 'options'], ['value', 'requiredWhen']);
      const name = fieldName(raw, path, ctx);
      const label = messageString(raw['label'], `${path}/label`);
      const rule = requiredWhen(raw, path, scope, ctx);
      const at = `${path}/options`;
      const list = bounded(raw['options'], at, 'options', LIMITS.maxSelectOptions);
      const [first, ...rest] = list.map((option, i) => selectOption(option, `${at}/${i}`));
      if (first === undefined) throw new Invalid('bad_type', at, 'a select needs an option');
      const options: [SelectOption, ...SelectOption[]] = [first, ...rest];
      const values = new Set<string>();
      for (const option of options) {
        if (values.has(option.value)) {
          throw new Invalid('duplicate_id', at, 'option values are unique in a select');
        }
        values.add(option.value);
      }
      const initial = fieldValue(raw, path, scope, (item, where) => {
        const text = optionValue(item, where);
        if (!values.has(text)) throw new Invalid('bad_enum', where, 'value must be an option');
        return text;
      });
      return { type, name, label, options, ...initial, ...rule };
    }
    case 'list': {
      if (ctx.inList) throw new Invalid('bad_scope', path, 'lists cannot nest');
      keys(raw, path, ['type', 'items', 'item'], []);
      const at = `${path}/items`;
      const items = raw['items'];
      if (!isPlainObject(items)) {
        throw new Invalid('bad_bind', at, 'list items must bind an array');
      }
      const bound = binding(items, at, scope);
      const item = child(raw['item'], `${path}/item`, { inList: true, form: ctx.form });
      return { type, items: bound, item };
    }
    case 'button': {
      if (ctx.form !== null) {
        throw new Invalid('bad_scope', path, 'buttons are action triggers outside forms');
      }
      if (ctx.inList) throw new Invalid('bad_scope', path, 'buttons cannot be inside list items');
      keys(raw, path, ['type', 'id', 'label', 'action', 'input'], ['confirm']);
      const id = triggerId(raw['id'], `${path}/id`, scope);
      scope.buttons += 1;
      if (scope.buttons > LIMITS.maxButtons) {
        throw new Invalid(
          'too_many_items',
          path,
          `trees have at most ${LIMITS.maxButtons} buttons`,
        );
      }
      const label = messageString(raw['label'], `${path}/label`);
      const action = patterned(
        raw['action'],
        `${path}/action`,
        PRIMITIVE_NAME_PATTERN,
        LIMITS.maxPrimitiveNameLength,
      );
      const input = actionInput(raw['input'], `${path}/input`, (item, at) =>
        buttonInputValue(item, at, scope),
      );
      const button = { type, id, label, action, input };
      return raw['confirm'] === undefined
        ? button
        : { ...button, confirm: messageString(raw['confirm'], `${path}/confirm`) };
    }
    case 'link': {
      keys(raw, path, ['type', 'label', 'page'], ['context']);
      const label = messageString(raw['label'], `${path}/label`);
      const page = patterned(raw['page'], `${path}/page`, PAGE_SLUG_PATTERN, LIMITS.maxSlugLength);
      if (raw['context'] === undefined) return { type, label, page };
      const at = `${path}/context`;
      const entries = boundedMap(
        raw['context'],
        at,
        'context',
        LIMITS.maxLinkContext,
        INPUT_FIELD_PATTERN,
      );
      const context: Record<string, Expression> = {};
      for (const [field, item] of Object.entries(entries)) {
        // A link's context never reads a form (ADR-0037).
        context[field] = expression(item, `${at}/${field}`, scope, ctx, 'none');
      }
      return { type, label, page, context };
    }
    case 'dateInput':
    case 'dateTimeInput':
    case 'moneyInput':
    case 'textArea':
    case 'referenceSelect':
      return kindNode(type, raw, path, scope, ctx);
    case 'summary':
      return summaryNode(raw, path, scope, ctx);
    case 'board':
      return boardNode(raw, path, scope, ctx);
    case 'hostBlock': {
      keys(raw, path, ['type', 'block'], []);
      const block = patterned(raw['block'], `${path}/block`, COMPONENT_NAME_PATTERN, 64);
      return { type, block };
    }
    case 'columns': {
      keys(raw, path, ['type', 'children'], []);
      const at = `${path}/children`;
      const cells = bounded(raw['children'], at, 'cells', MAX_COLUMNS);
      const [first, ...rest] = cells.map((item, i) => child(item, `${at}/${i}`));
      if (first === undefined) throw new Invalid('bad_type', at, 'a row has at least one cell');
      return { type, children: [first, ...rest] };
    }
    default:
      return unreachable(type);
  }
}

function dataRequest(entry: PlainObject, path: string): DataRequestTemplate {
  keys(entry, path, ['resource', 'input'], []);
  const resource = patterned(
    entry['resource'],
    `${path}/resource`,
    PRIMITIVE_NAME_PATTERN,
    LIMITS.maxPrimitiveNameLength,
  );
  // The runtime substitutes the bindings; the browser only checks the template.
  const at = `${path}/input`;
  const fields = boundedMap(
    entry['input'],
    at,
    'input',
    LIMITS.maxInputFields,
    INPUT_FIELD_PATTERN,
  );
  const input: Record<string, InputValue> = {};
  for (const [field, item] of Object.entries(fields)) {
    input[field] = inputValue(item, `${at}/${field}`);
  }
  return { resource, input };
}

/**
 * A record query: `{ collection, where? (at most 2 fields), limit? (1 to 50) }`, or an aggregate
 * query (`aggregate`, no `limit`).
 */
function queryTemplate(value: unknown, path: string): QueryTemplate {
  const raw = object(value, path, 'query');
  keys(raw, path, ['collection'], ['where', 'limit', 'orderBy', 'aggregate']);
  if (raw['aggregate'] !== undefined && raw['limit'] !== undefined) {
    throw new Invalid('unknown_key', `${path}/limit`, 'an aggregate query has no limit');
  }
  const collection = patterned(
    raw['collection'],
    `${path}/collection`,
    COLLECTION_NAME_PATTERN,
    LIMITS.maxNameLength,
  );
  const query: { -readonly [K in keyof QueryTemplate]: QueryTemplate[K] } = { collection };
  if (raw['where'] !== undefined) {
    query.where = fieldValues(raw['where'], `${path}/where`, 'where', LIMITS.maxWhereFields);
  }
  const limit = raw['limit'];
  if (limit !== undefined) {
    if (
      typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > LIMITS.maxQueryLimit
    ) {
      throw new Invalid(
        'bad_number',
        `${path}/limit`,
        `limit is an integer from 1 to ${LIMITS.maxQueryLimit}`,
      );
    }
    query.limit = limit;
  }
  if (raw['orderBy'] !== undefined) {
    query.orderBy = queryOrder(raw['orderBy'], `${path}/orderBy`, FIELD_NAME_PATTERN);
  }
  if (raw['aggregate'] !== undefined) {
    query.aggregate = aggregate(raw['aggregate'], `${path}/aggregate`);
  }
  return query;
}

/**
 * A data source: a host resource call, one feature-storage record (`{ record }`), or a bounded
 * query of feature-storage records (`{ query }`).
 */
function dataSource(value: unknown, path: string): DataSource {
  const entry = object(value, path, 'data source');
  if (Object.hasOwn(entry, 'query')) {
    keys(entry, path, ['query'], []);
    return { query: queryTemplate(entry['query'], `${path}/query`) };
  }
  if (!Object.hasOwn(entry, 'record')) return dataRequest(entry, path);
  keys(entry, path, ['record'], []);
  return { record: recordLocator(entry['record'], `${path}/record`) };
}

/** Whether a validated data source is a record query (its panel value is `{ items, truncated }`). */
export function isQuerySource(
  source: DataSource | undefined,
): source is Extract<DataSource, { query: unknown }> {
  return source !== undefined && 'query' in source;
}

/** Whether a validated data source reads a record (its panel value is a record or `null`). */
export function isRecordSource(
  source: DataSource | undefined,
): source is Extract<DataSource, { record: unknown }> {
  return source !== undefined && 'record' in source;
}

function dataSources(value: unknown, path: string): UiTree['data'] {
  const data = boundedMap(value, path, 'data', LIMITS.maxDataKeys, DATA_KEY_PATTERN);
  const out: Record<string, DataSource> = {};
  let records = 0;
  for (const [name, request] of Object.entries(data)) {
    const source = dataSource(request, `${path}/${name}`);
    if (isRecordSource(source) || isQuerySource(source)) {
      records += 1;
      if (records > LIMITS.maxRecordSources) {
        throw new Invalid(
          'too_many_items',
          `${path}/${name}`,
          `trees have at most ${LIMITS.maxRecordSources} record sources and queries`,
        );
      }
    }
    out[name] = source;
  }
  return out;
}

const encoder = new TextEncoder();

/**
 * UTF-8 size of `JSON.stringify(value)`. For a parsed JSON value without lone surrogates this
 * equals the size of its RFC 8785 canonical form: neither writes whitespace, both format numbers
 * with ECMAScript `Number.prototype.toString` and escape strings the same way, and key order does
 * not change the length (`conformance.test.ts` checks this against `canonicalBytes`).
 */
export function serializedBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

export function tree(value: unknown, path: string): UiTree {
  const raw = object(value, path, 'tree');
  keys(raw, path, ['protocol', 'data', 'root'], []);
  if (raw['protocol'] !== UI_PROTOCOL_VERSION) {
    throw new Invalid('bad_protocol', `${path}/protocol`, 'unsupported UI protocol version');
  }
  if (serializedBytes(raw) > LIMITS.maxTreeBytes) {
    throw new Invalid('too_large', path, `trees are at most ${LIMITS.maxTreeBytes} bytes`);
  }
  const data = dataSources(raw['data'], `${path}/data`);
  // A menu profile (ADR-0041): a `menu` root, nothing else, no data.
  const rootValue = raw['root'];
  if (isPlainObject(rootValue) && rootValue['type'] === 'menu') {
    if (Object.keys(data).length > 0) {
      throw new Invalid('bad_scope', `${path}/data`, 'a menu tree reads no data');
    }
    return { protocol: UI_PROTOCOL_VERSION, data, root: menuNode(rootValue, `${path}/root`) };
  }
  const records = new Set<string>();
  const recordKeys = new Set<string>();
  const aggregates = new Map<string, Aggregate>();
  const lists = new Set<string>();
  for (const [key, source] of Object.entries(data)) {
    if (source !== undefined && isRecordSource(source)) {
      records.add(locatorKey(source.record));
      recordKeys.add(key);
    }
    if (isQuerySource(source) && source.query.aggregate !== undefined) {
      aggregates.set(key, source.query.aggregate);
    } else if (isQuerySource(source)) {
      lists.add(key);
    }
  }
  const scope: TreeScope = {
    declared: new Set(Object.keys(data)),
    records,
    recordKeys,
    triggers: new Set(),
    aggregates,
    summaries: new Set(),
    lists,
    boards: 0,
    nodes: 0,
    forms: 0,
    buttons: 0,
  };
  const root = node(raw['root'], `${path}/root`, 1, scope, TOP_LEVEL);
  checkRegionShape(root, `${path}/root`);
  return { protocol: UI_PROTOCOL_VERSION, data, root };
}
