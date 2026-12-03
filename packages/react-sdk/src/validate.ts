/**
 * Client-side validation of slot responses, panels and UI trees (ADR-0007 §5: "validated twice").
 *
 * The host server validates every tree before sending it; the renderer validates again so a bug
 * or a compromised server response can never reach React as anything but inert text. This is a
 * small hand-written validator on purpose: Ajv would multiply the browser bundle and compiles
 * validators with `new Function`, which a strict CSP forbids.
 *
 * It accepts exactly what `@adaptive/protocol` accepts for a parsed document: the `schema` stage
 * of `protocol/schemas/{ui-tree,slot-response}.schema.json` (closed objects, enums, patterns,
 * string, array and map bounds) and the `semantic` stage (node count and depth, condition depth,
 * declared data keys, canonical tree size, unique panels, panel data keys).
 * `conformance.test.ts` runs it over every shared protocol fixture. Results carry a stable
 * `code` and a JSON-pointer-like `path`, never data values.
 *
 * Phase 2 nodes and record sources follow the **draft** in `draft.ts` (forms, fields, lists,
 * buttons) until P2-P makes it canonical; `draft-fixtures/` holds the cases until then.
 */

import {
  COLLECTION_NAME_PATTERN,
  DRAFT_LIMITS,
  FIELD_NAME_PATTERN,
  FORM_BIND_PATH_PATTERN,
  FORM_ID_PATTERN,
  ITEM_BIND_PATH_PATTERN,
  RECORD_ID_PATTERN,
} from './draft.ts';
import type {
  ActionCall,
  ActionInputValue,
  DataSource,
  FormSubmit,
  RecordIdValue,
  RecordRef,
  SelectOption,
} from './draft.ts';
import {
  BIND_PATH_PATTERN,
  DATA_KEY_PATTERN,
  DIAGNOSTIC_ID_PATTERN,
  FEATURE_ID_PATTERN,
  INPUT_FIELD_PATTERN,
  LIMITS,
  MESSAGE_PATTERN,
  PANEL_ID_PATTERN,
  PRIMITIVE_NAME_PATTERN,
  SLOT_BIND_PATH_PATTERN,
  UI_PROTOCOL_VERSION,
} from './protocol.ts';
import type {
  Binding,
  Condition,
  DataRequestTemplate,
  Expression,
  InputValue,
  JsonObject,
  JsonValue,
  KeyValueItem,
  Literal,
  SlotResponseEnvelope,
  UiNode,
  UiTree,
  ValidPanel,
} from './protocol.ts';

/** Why a document was rejected. Stable identifiers, safe to log. */
export type ValidationCode =
  | 'bad_type'
  | 'unknown_key'
  | 'missing_field'
  | 'bad_enum'
  | 'bad_string'
  | 'bad_number'
  | 'bad_bind'
  | 'bad_condition'
  | 'bad_protocol'
  | 'too_many_nodes'
  | 'too_deep'
  | 'condition_too_deep'
  | 'too_large'
  /** An array or map over its bound (stack children, rows, conditions, data keys, inputs). */
  | 'too_many_items'
  | 'too_many_panels'
  /** A `data.<key>` binding names a key the tree's `data` does not declare. */
  | 'undeclared_data'
  /** A panel's `data` keys differ from its tree's declared keys. */
  | 'data_mismatch'
  /** Two panels of one response share (feature, panelId). */
  | 'duplicate_panel'
  /** Two forms of one tree share an id, or two fields of one form share a name. */
  | 'duplicate_id'
  /**
   * A node or binding outside the place it may appear: a field outside a form, a form inside a
   * form or a list item, a button inside a form, `item.*` outside a list item, `form.*` outside a
   * form's `thenAction.input`.
   */
  | 'bad_scope';

export interface ValidationFailure {
  readonly ok: false;
  readonly code: ValidationCode;
  /** Location of the problem, e.g. `/root/children/2/tone`. Never contains data values. */
  readonly path: string;
  readonly message: string;
}

export type ValidationResult<T> = { readonly ok: true; readonly value: T } | ValidationFailure;

class Invalid extends Error {
  readonly code: ValidationCode;
  readonly path: string;

  constructor(code: ValidationCode, path: string, message: string) {
    super(message);
    this.code = code;
    this.path = path;
  }
}

function run<T>(check: () => T): ValidationResult<T> {
  try {
    return { ok: true, value: check() };
  } catch (error) {
    if (error instanceof Invalid) {
      return { ok: false, code: error.code, path: error.path || '/', message: error.message };
    }
    // Anything else (e.g. a getter throwing on a non-JSON value) is still just an invalid input.
    return { ok: false, code: 'bad_type', path: '/', message: 'value is not plain JSON' };
  }
}

// --- Primitive checks --------------------------------------------------------------------------

type PlainObject = Readonly<Record<string, unknown>>;

/** Nesting bound for free-form JSON (panel data, slot context) checked in the browser. */
const MAX_JSON_DEPTH = 64;

/** A JSON object: not null, not an array, prototype `Object.prototype` or `null`. */
export function isPlainObject(value: unknown): value is PlainObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isJsonValue(value: unknown, depth: number): value is JsonValue {
  if (depth > MAX_JSON_DEPTH) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1));
  return isPlainObject(value) && Object.values(value).every((item) => isJsonValue(item, depth + 1));
}

/** Deep check: a plain object whose values are all JSON (finite numbers, no cycles, depth-bounded). */
export function isJsonObject(value: unknown): value is JsonObject {
  return isPlainObject(value) && isJsonValue(value, 1);
}

function object(value: unknown, path: string, what: string): PlainObject {
  if (!isPlainObject(value)) throw new Invalid('bad_type', path, `${what} must be an object`);
  return value;
}

function array(value: unknown, path: string, what: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Invalid('bad_type', path, `${what} must be an array`);
  return value;
}

/** An array of at most `max` items. */
function bounded(value: unknown, path: string, what: string, max: number): readonly unknown[] {
  const items = array(value, path, what);
  if (items.length > max) throw new Invalid('too_many_items', path, `at most ${max} ${what}`);
  return items;
}

/** An object of at most `max` members whose names match `pattern` (at most 64 characters). */
function boundedMap(
  value: unknown,
  path: string,
  what: string,
  max: number,
  pattern: RegExp,
): PlainObject {
  const map = object(value, path, what);
  const names = Object.keys(map);
  if (names.length > max) throw new Invalid('too_many_items', path, `at most ${max} ${what} keys`);
  for (const name of names) {
    // The name may be hostile text: report the map, not the name.
    if (name.length > LIMITS.maxIdLength || !pattern.test(name)) {
      throw new Invalid('bad_string', path, `invalid ${what} key`);
    }
  }
  return map;
}

/** Rejects keys outside `allowed` and missing `required` keys. */
function keys(
  value: PlainObject,
  path: string,
  required: readonly string[],
  optional: readonly string[],
): void {
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) {
      // The key itself may be hostile text: report its position, not its content.
      throw new Invalid('unknown_key', path, 'unexpected property');
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      throw new Invalid('missing_field', `${path}/${key}`, `missing required property "${key}"`);
    }
  }
}

function enumValue<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  const match = allowed.find((candidate) => candidate === value);
  if (match === undefined) {
    throw new Invalid('bad_enum', path, `must be one of ${allowed.join(', ')}`);
  }
  return match;
}

/** For exhaustive switches: the type checker proves this is never called. */
function unreachable(value: never): never {
  throw new Invalid('bad_type', '/', `unexpected ${String(value)}`);
}

function patterned(value: unknown, path: string, pattern: RegExp, maxLength: number): string {
  if (typeof value !== 'string' || value.length > maxLength || !pattern.test(value)) {
    throw new Invalid('bad_string', path, 'invalid identifier');
  }
  return value;
}

function codePointLength(value: string): number {
  let count = 0;
  // Iterating a string yields code points, so a surrogate pair counts once.
  for (const _ of value) count += 1;
  return count;
}

/** A user-visible string under the protocol `message` rules (≤ 500 code points, no controls). */
function messageString(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new Invalid('bad_type', path, 'must be a string');
  // JSON.parse lets an escaped lone surrogate through; the protocol's parse stage rejects it.
  if (!value.isWellFormed()) throw new Invalid('bad_string', path, 'contains a lone surrogate');
  if (codePointLength(value) > LIMITS.maxStringCodePoints) {
    throw new Invalid('bad_string', path, `longer than ${LIMITS.maxStringCodePoints} characters`);
  }
  if (!MESSAGE_PATTERN.test(value)) {
    throw new Invalid('bad_string', path, 'contains a forbidden control or format character');
  }
  return value;
}

/** Whether `value` is a string under the protocol `message` rules, safe to show as text. */
export function isMessage(value: unknown): value is string {
  try {
    messageString(value, '');
    return true;
  } catch {
    return false;
  }
}

// --- Expressions and conditions ----------------------------------------------------------------

/** Per-tree state: the declared data keys, the running node count and the form ids seen. */
interface TreeScope {
  readonly declared: ReadonlySet<string>;
  readonly formIds: Set<string>;
  nodes: number;
}

/** Where a node sits: inside a list item (`item.*` allowed) and inside which form. */
interface NodeContext {
  readonly inList: boolean;
  /** Field names of the enclosing form, or `null` outside forms. */
  readonly form: Set<string> | null;
}

const TOP_LEVEL: NodeContext = { inList: false, form: null };

function bindPath(value: PlainObject, path: string, pattern: RegExp): string {
  keys(value, path, ['bind'], []);
  const bind = value['bind'];
  if (typeof bind !== 'string' || bind.length > LIMITS.maxBindLength || !pattern.test(bind)) {
    throw new Invalid('bad_bind', `${path}/bind`, `bind path must match ${pattern.source}`);
  }
  return bind;
}

/** A literal: a `message` string, a finite number, a boolean or `null`. */
function literal(value: unknown, path: string): Literal {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Invalid('bad_number', path, 'must be a finite number');
    return value;
  }
  if (typeof value === 'string') return messageString(value, path);
  throw new Invalid('bad_type', path, 'must be a literal or a binding');
}

/** A bind path that matches `pattern`, if `value` is one (no error otherwise). */
function bindMatching(value: PlainObject, pattern: RegExp): string | null {
  const bind = value['bind'];
  return typeof bind === 'string' && bind.length <= LIMITS.maxBindLength && pattern.test(bind)
    ? bind
    : null;
}

/**
 * A literal, or a `data.*` / `slot.*` binding whose data key the tree declares, or (inside a
 * list item only) an `item.*` binding. `form.*` is never an expression: submitted values are
 * not rendered.
 */
function expression(value: unknown, path: string, scope: TreeScope, ctx: NodeContext): Expression {
  if (!isPlainObject(value)) return literal(value, path);
  keys(value, path, ['bind'], []);
  const item = bindMatching(value, ITEM_BIND_PATH_PATTERN);
  if (item !== null) {
    if (!ctx.inList) {
      throw new Invalid('bad_scope', `${path}/bind`, 'item.* binds are allowed only in list items');
    }
    return { bind: item };
  }
  if (bindMatching(value, FORM_BIND_PATH_PATTERN) !== null) {
    throw new Invalid('bad_scope', `${path}/bind`, 'form.* binds are allowed only in thenAction');
  }
  const bind = bindPath(value, path, BIND_PATH_PATTERN);
  const [root, key] = bind.split('.');
  if (root === 'data' && (key === undefined || !scope.declared.has(key))) {
    throw new Invalid('undeclared_data', `${path}/bind`, 'binding names an undeclared data key');
  }
  const binding: Binding = { bind };
  return binding;
}

/** A resource input value: a literal or a `slot.*` binding (never `data.*`). */
function inputValue(value: unknown, path: string): InputValue {
  if (!isPlainObject(value)) return literal(value, path);
  return { bind: bindPath(value, path, SLOT_BIND_PATH_PATTERN) };
}

const CONDITION_OPERATORS = ['eq', 'ne', 'gt', 'lt', 'truthy', 'not', 'all', 'any'] as const;
type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

function pairOf(operand: unknown, at: string, op: ConditionOperator): readonly unknown[] {
  const pair = array(operand, at, op);
  if (pair.length !== 2) throw new Invalid('bad_condition', at, `${op} takes two operands`);
  return pair;
}

function condition(
  value: unknown,
  path: string,
  depth: number,
  scope: TreeScope,
  ctx: NodeContext,
): Condition {
  if (depth > LIMITS.maxConditionDepth) {
    throw new Invalid(
      'condition_too_deep',
      path,
      `conditions nest at most ${LIMITS.maxConditionDepth} deep`,
    );
  }
  const raw = object(value, path, 'condition');
  const ops = Object.keys(raw);
  if (ops.length !== 1) {
    throw new Invalid('bad_condition', path, 'a condition has exactly one operator');
  }
  const op = enumValue<ConditionOperator>(ops[0], path, CONDITION_OPERATORS);
  const at = `${path}/${op}`;
  const operand = raw[op];
  switch (op) {
    case 'eq':
    case 'ne': {
      const pair = pairOf(operand, at, op);
      const operands: [Expression, Expression] = [
        expression(pair[0], `${at}/0`, scope, ctx),
        expression(pair[1], `${at}/1`, scope, ctx),
      ];
      return op === 'eq' ? { eq: operands } : { ne: operands };
    }
    case 'gt':
    case 'lt': {
      const pair = pairOf(operand, at, op);
      const bound = pair[1];
      if (typeof bound !== 'number' || !Number.isFinite(bound)) {
        throw new Invalid('bad_number', `${at}/1`, `${op} compares against a number literal`);
      }
      const operands: [Expression, number] = [expression(pair[0], `${at}/0`, scope, ctx), bound];
      return op === 'gt' ? { gt: operands } : { lt: operands };
    }
    case 'truthy':
      return { truthy: expression(operand, at, scope, ctx) };
    case 'not':
      return { not: condition(operand, at, depth + 1, scope, ctx) };
    case 'all':
    case 'any': {
      const list = bounded(operand, at, 'conditions', LIMITS.maxConditions);
      const [first, ...rest] = list.map((item, index) =>
        condition(item, `${at}/${index}`, depth + 1, scope, ctx),
      );
      if (first === undefined) throw new Invalid('bad_condition', at, `${op} needs a condition`);
      const conditions: [Condition, ...Condition[]] = [first, ...rest];
      return op === 'all' ? { all: conditions } : { any: conditions };
    }
    default:
      return unreachable(op);
  }
}

// --- Nodes -------------------------------------------------------------------------------------

const NODE_TYPES = [
  'stack',
  'text',
  'badge',
  'alert',
  'keyValue',
  'when',
  'form',
  'checkbox',
  'input',
  'select',
  'list',
  'button',
] as const;
const GAPS = ['sm', 'md', 'lg'] as const;
const TEXT_TONES = ['default', 'muted', 'strong'] as const;
const BADGE_TONES = ['neutral', 'success', 'warning', 'danger'] as const;
const ALERT_TONES = ['info', 'success', 'warning', 'danger'] as const;
const INPUT_TYPES = ['text', 'number'] as const;

function keyValueItem(
  value: unknown,
  path: string,
  scope: TreeScope,
  ctx: NodeContext,
): KeyValueItem {
  const entry = object(value, path, 'item');
  keys(entry, path, ['label', 'value'], []);
  return {
    label: messageString(entry['label'], `${path}/label`),
    value: expression(entry['value'], `${path}/value`, scope, ctx),
  };
}

/** A record id: a literal SDK record id or a `slot.*` binding. */
function recordId(value: unknown, path: string): RecordIdValue {
  if (isPlainObject(value)) return { bind: bindPath(value, path, SLOT_BIND_PATH_PATTERN) };
  return patterned(value, path, RECORD_ID_PATTERN, 64);
}

/** `{ collection, id }`, in a `record` data source and in a form's `saveRecord`. */
function recordRef(value: unknown, path: string): RecordRef {
  const raw = object(value, path, 'record reference');
  keys(raw, path, ['collection', 'id'], []);
  return {
    collection: patterned(raw['collection'], `${path}/collection`, COLLECTION_NAME_PATTERN, 32),
    id: recordId(raw['id'], `${path}/id`),
  };
}

/**
 * An action input value: a literal, a `slot.*` or declared `data.*` binding, or (in a form's
 * `thenAction` only) a `form.<field>` binding. Never `item.*`: the server evaluates action input
 * from its own tree, outside any list item.
 */
function actionInputValue(
  value: unknown,
  path: string,
  scope: TreeScope,
  allowForm: boolean,
): ActionInputValue {
  if (isPlainObject(value) && bindMatching(value, FORM_BIND_PATH_PATTERN) !== null) {
    keys(value, path, ['bind'], []);
    if (!allowForm) {
      throw new Invalid('bad_scope', `${path}/bind`, 'form.* binds are allowed only in thenAction');
    }
    return { bind: String(value['bind']) };
  }
  if (isPlainObject(value) && bindMatching(value, ITEM_BIND_PATH_PATTERN) !== null) {
    throw new Invalid('bad_scope', `${path}/bind`, 'action input cannot bind item.*');
  }
  return expression(value, path, scope, TOP_LEVEL);
}

/** An action name (at `path/<nameKey>`) and its input map (at `path/input`). */
function actionCall(
  raw: PlainObject,
  nameKey: string,
  path: string,
  scope: TreeScope,
  allowForm: boolean,
): ActionCall {
  const action = patterned(
    raw[nameKey],
    `${path}/${nameKey}`,
    PRIMITIVE_NAME_PATTERN,
    LIMITS.maxPrimitiveNameLength,
  );
  const input = raw['input'];
  const at = `${path}/input`;
  const fields = boundedMap(input, at, 'input', LIMITS.maxInputFields, INPUT_FIELD_PATTERN);
  const out: Record<string, ActionInputValue> = {};
  for (const [field, item] of Object.entries(fields)) {
    out[field] = actionInputValue(item, `${at}/${field}`, scope, allowForm);
  }
  return { name: action, input: out };
}

function formSubmit(value: unknown, path: string, scope: TreeScope): FormSubmit {
  const raw = object(value, path, 'submit');
  keys(raw, path, [], ['saveRecord', 'thenAction']);
  if (raw['saveRecord'] === undefined && raw['thenAction'] === undefined) {
    throw new Invalid('missing_field', path, 'submit needs saveRecord, thenAction or both');
  }
  let thenAction: ActionCall | undefined;
  if (raw['thenAction'] !== undefined) {
    const at = `${path}/thenAction`;
    const call = object(raw['thenAction'], at, 'thenAction');
    keys(call, at, ['name', 'input'], []);
    thenAction = actionCall(call, 'name', at, scope, true);
  }
  const saveRecord =
    raw['saveRecord'] === undefined
      ? undefined
      : recordRef(raw['saveRecord'], `${path}/saveRecord`);
  return {
    ...(saveRecord === undefined ? {} : { saveRecord }),
    ...(thenAction === undefined ? {} : { thenAction }),
  };
}

/** Registers a field's name in its form: fields live only in forms, outside list items. */
function fieldName(raw: PlainObject, path: string, ctx: NodeContext): string {
  if (ctx.form === null) throw new Invalid('bad_scope', path, 'fields belong inside a form');
  if (ctx.inList) throw new Invalid('bad_scope', path, 'fields cannot be inside list items');
  const name = patterned(raw['name'], `${path}/name`, FIELD_NAME_PATTERN, 32);
  if (ctx.form.has(name)) {
    throw new Invalid('duplicate_id', `${path}/name`, 'field names are unique in a form');
  }
  ctx.form.add(name);
  if (ctx.form.size > DRAFT_LIMITS.maxFormFields) {
    throw new Invalid(
      'too_many_items',
      path,
      `forms have at most ${DRAFT_LIMITS.maxFormFields} fields`,
    );
  }
  return name;
}

function finiteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Invalid('bad_number', path, 'must be a finite number');
  }
  return value;
}

function selectOption(value: unknown, path: string): SelectOption {
  const raw = object(value, path, 'option');
  keys(raw, path, ['value', 'label'], []);
  return {
    value: messageString(raw['value'], `${path}/value`),
    label: messageString(raw['label'], `${path}/label`),
  };
}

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
        keyValueItem(item, `${at}/${i}`, scope, ctx),
      );
      return { type, items };
    }
    case 'when': {
      keys(raw, path, ['type', 'test', 'then'], ['else']);
      const test = condition(raw['test'], `${path}/test`, 1, scope, ctx);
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
      keys(raw, path, ['type', 'id', 'submit', 'children'], ['submitLabel']);
      const id = patterned(raw['id'], `${path}/id`, FORM_ID_PATTERN, LIMITS.maxIdLength);
      if (scope.formIds.has(id)) {
        throw new Invalid('duplicate_id', `${path}/id`, 'form ids are unique in a tree');
      }
      scope.formIds.add(id);
      if (scope.formIds.size > DRAFT_LIMITS.maxForms) {
        throw new Invalid(
          'too_many_items',
          path,
          `trees have at most ${DRAFT_LIMITS.maxForms} forms`,
        );
      }
      const submit = formSubmit(raw['submit'], `${path}/submit`, scope);
      const at = `${path}/children`;
      const inner: NodeContext = { inList: false, form: new Set() };
      const children = bounded(raw['children'], at, 'children', DRAFT_LIMITS.maxFormChildren).map(
        (item, i) => child(item, `${at}/${i}`, inner),
      );
      return raw['submitLabel'] === undefined
        ? { type, id, submit, children }
        : {
            type,
            id,
            submit,
            children,
            submitLabel: messageString(raw['submitLabel'], `${path}/submitLabel`),
          };
    }
    case 'checkbox': {
      keys(raw, path, ['type', 'name', 'label'], ['value']);
      const name = fieldName(raw, path, ctx);
      const label = messageString(raw['label'], `${path}/label`);
      return raw['value'] === undefined
        ? { type, name, label }
        : { type, name, label, value: expression(raw['value'], `${path}/value`, scope, ctx) };
    }
    case 'input': {
      keys(raw, path, ['type', 'name', 'label', 'inputType'], ['maxLength', 'min', 'max', 'value']);
      const name = fieldName(raw, path, ctx);
      const label = messageString(raw['label'], `${path}/label`);
      const inputType = enumValue(raw['inputType'], `${path}/inputType`, INPUT_TYPES);
      const initial =
        raw['value'] === undefined
          ? {}
          : { value: expression(raw['value'], `${path}/value`, scope, ctx) };
      if (inputType === 'text') {
        if (raw['min'] !== undefined || raw['max'] !== undefined) {
          throw new Invalid('unknown_key', path, 'min and max apply to number inputs only');
        }
        const maxLength = raw['maxLength'];
        if (maxLength === undefined) return { type, name, label, inputType, ...initial };
        if (
          typeof maxLength !== 'number' ||
          !Number.isInteger(maxLength) ||
          maxLength < 1 ||
          maxLength > DRAFT_LIMITS.maxInputLength
        ) {
          throw new Invalid(
            'bad_number',
            `${path}/maxLength`,
            `maxLength is an integer from 1 to ${DRAFT_LIMITS.maxInputLength}`,
          );
        }
        return { type, name, label, inputType, maxLength, ...initial };
      }
      if (raw['maxLength'] !== undefined) {
        throw new Invalid('unknown_key', path, 'maxLength applies to text inputs only');
      }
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
      };
    }
    case 'select': {
      keys(raw, path, ['type', 'name', 'label', 'options'], ['value']);
      const name = fieldName(raw, path, ctx);
      const label = messageString(raw['label'], `${path}/label`);
      const at = `${path}/options`;
      const list = bounded(raw['options'], at, 'options', DRAFT_LIMITS.maxSelectOptions);
      if (list.length === 0) throw new Invalid('bad_type', at, 'a select needs an option');
      const options = list.map((option, i) => selectOption(option, `${at}/${i}`));
      return raw['value'] === undefined
        ? { type, name, label, options }
        : {
            type,
            name,
            label,
            options,
            value: expression(raw['value'], `${path}/value`, scope, ctx),
          };
    }
    case 'list': {
      keys(raw, path, ['type', 'items', 'item'], []);
      const at = `${path}/items`;
      if (!isPlainObject(raw['items'])) {
        throw new Invalid('bad_bind', at, 'list items must bind an array');
      }
      // The items binding is evaluated outside the item: `item.*` refers to an enclosing list.
      const items = expression(raw['items'], at, scope, ctx);
      if (items === null || typeof items !== 'object') {
        throw new Invalid('bad_bind', at, 'list items must bind an array');
      }
      const item = child(raw['item'], `${path}/item`, { inList: true, form: ctx.form });
      return { type, items, item };
    }
    case 'button': {
      if (ctx.form !== null) {
        throw new Invalid('bad_scope', path, 'buttons are action triggers outside forms');
      }
      keys(raw, path, ['type', 'label', 'action', 'input'], ['confirm']);
      const label = messageString(raw['label'], `${path}/label`);
      const call = actionCall(raw, 'action', path, scope, false);
      const button = { type, label, action: call.name, input: call.input };
      return raw['confirm'] === undefined
        ? button
        : { ...button, confirm: messageString(raw['confirm'], `${path}/confirm`) };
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

/** A data source: a host resource call, or (`{ record }`) one feature-storage record. */
function dataSource(value: unknown, path: string): DataSource {
  const entry = object(value, path, 'data source');
  if (!Object.hasOwn(entry, 'record')) return dataRequest(entry, path);
  keys(entry, path, ['record'], []);
  return { record: recordRef(entry['record'], `${path}/record`) };
}

/** Whether a validated data source reads a record (its panel output may be `null`). */
export function isRecordSource(source: DataSource | undefined): boolean {
  return source !== undefined && 'record' in source;
}

function dataSources(value: unknown, path: string): UiTree['data'] {
  const data = boundedMap(value, path, 'data', LIMITS.maxDataKeys, DATA_KEY_PATTERN);
  const out: Record<string, DataSource> = {};
  let records = 0;
  for (const [name, request] of Object.entries(data)) {
    const source = dataSource(request, `${path}/${name}`);
    if (isRecordSource(source)) {
      records += 1;
      if (records > DRAFT_LIMITS.maxRecordSources) {
        throw new Invalid(
          'too_many_items',
          `${path}/${name}`,
          `trees have at most ${DRAFT_LIMITS.maxRecordSources} record sources`,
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
function serializedBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

function tree(value: unknown, path: string): UiTree {
  const raw = object(value, path, 'tree');
  keys(raw, path, ['protocol', 'data', 'root'], []);
  if (raw['protocol'] !== UI_PROTOCOL_VERSION) {
    throw new Invalid('bad_protocol', `${path}/protocol`, 'unsupported UI protocol version');
  }
  if (serializedBytes(raw) > LIMITS.maxTreeBytes) {
    throw new Invalid('too_large', path, `trees are at most ${LIMITS.maxTreeBytes} bytes`);
  }
  const data = dataSources(raw['data'], `${path}/data`);
  const scope: TreeScope = { declared: new Set(Object.keys(data)), formIds: new Set(), nodes: 0 };
  const root = node(raw['root'], `${path}/root`, 1, scope, TOP_LEVEL);
  return { protocol: UI_PROTOCOL_VERSION, data, root };
}

// --- Public entry points -----------------------------------------------------------------------

/**
 * Validates a `ui-tree` as it is embedded in a slot response and returns a normalized copy. The
 * standalone document's pre-parse limits (16 KiB raw, JSON depth 32) concern bytes the browser
 * never receives; the embedded-tree rules (16 KiB canonical, node and condition depth) apply.
 */
export function validateTree(value: unknown): ValidationResult<UiTree> {
  return run(() => tree(value, ''));
}

/**
 * Resolved data by data key: exactly the tree's keys, each a plain JSON object; a `record`
 * source may also be `null` (no such record).
 */
function panelData(
  value: unknown,
  declared: UiTree['data'],
): Readonly<Record<string, JsonObject | null>> {
  const data = object(value, '/data', 'data');
  const expected = Object.keys(declared);
  if (
    Object.keys(data).length !== expected.length ||
    !expected.every((key) => Object.hasOwn(data, key))
  ) {
    throw new Invalid('data_mismatch', '/data', "data keys must equal the tree's data keys");
  }
  const out: Record<string, JsonObject | null> = {};
  for (const key of expected) {
    const output = data[key];
    if (output === null && isRecordSource(declared[key])) {
      out[key] = null;
      continue;
    }
    if (!isJsonObject(output)) {
      throw new Invalid('bad_type', `/data/${key}`, 'resource output must be a JSON object');
    }
    out[key] = output;
  }
  return out;
}

/** Validates one panel of a slot response, including its tree and its data keys. */
export function validatePanel(value: unknown): ValidationResult<ValidPanel> {
  return run(() => {
    const raw = object(value, '', 'panel');
    keys(raw, '', ['feature', 'panelId', 'diagnosticId', 'tree', 'data'], []);
    const feature = patterned(raw['feature'], '/feature', FEATURE_ID_PATTERN, LIMITS.maxIdLength);
    const panelId = patterned(raw['panelId'], '/panelId', PANEL_ID_PATTERN, LIMITS.maxIdLength);
    const diagnosticId = patterned(raw['diagnosticId'], '/diagnosticId', DIAGNOSTIC_ID_PATTERN, 32);
    const validTree = tree(raw['tree'], '/tree');
    const data = panelData(raw['data'], validTree.data);
    return { feature, panelId, diagnosticId, tree: validTree, data };
  });
}

/**
 * Validates the envelope of the same-origin route's response: at most 16 panels, no two with the
 * same (feature, panelId). Each panel is then validated on its own with {@link validatePanel},
 * so one bad panel cannot hide the others.
 */
export function validateSlotResponse(value: unknown): ValidationResult<SlotResponseEnvelope> {
  return run(() => {
    const raw = object(value, '', 'slot response');
    keys(raw, '', ['panels'], []);
    const panels = array(raw['panels'], '/panels', 'panels');
    if (panels.length > LIMITS.maxPanels) {
      throw new Invalid('too_many_panels', '/panels', `at most ${LIMITS.maxPanels} panels`);
    }
    const seen = new Set<string>();
    for (const [index, panel] of panels.entries()) {
      if (!isPlainObject(panel)) continue;
      const id = JSON.stringify([panel['feature'], panel['panelId']]);
      if (seen.has(id)) {
        throw new Invalid('duplicate_panel', `/panels/${index}`, 'duplicate (feature, panelId)');
      }
      seen.add(id);
    }
    return { panels };
  });
}

/** The panel's `diagnosticId` if present and well-formed, even when the rest is invalid. */
export function diagnosticIdOf(value: unknown): string | undefined {
  if (!isPlainObject(value)) return undefined;
  const id = value['diagnosticId'];
  return typeof id === 'string' && DIAGNOSTIC_ID_PATTERN.test(id) ? id : undefined;
}
