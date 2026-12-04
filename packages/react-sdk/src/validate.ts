/**
 * Client-side validation of slot responses, panels, UI trees and submit answers (ADR-0007 §5:
 * "validated twice").
 *
 * The host server validates every tree before sending it; the renderer validates again so a bug
 * or a compromised server response can never reach React as anything but inert text. This is a
 * small hand-written validator on purpose: Ajv would multiply the browser bundle and compiles
 * validators with `new Function`, which a strict CSP forbids.
 *
 * It accepts exactly what `@eachform/protocol` accepts for a parsed document: the `schema` stage
 * of `protocol/schemas/{ui-tree,slot-response,feature-record,submit-response,submit-problem}`
 * (closed objects, enums, patterns, string, array and map bounds) and the `semantic` stage (node
 * count and depth, condition depth, declared data keys, canonical tree size, unique panels,
 * panel data keys, forms, fields, lists, buttons and record sources, records and problem
 * members). `conformance.test.ts` runs it over every shared protocol fixture. Results carry a
 * stable `code` and a JSON-pointer-like `path`, never data values.
 */

import {
  BIND_PATH_PATTERN,
  COLLECTION_NAME_PATTERN,
  DATA_KEY_PATTERN,
  DIAGNOSTIC_ID_PATTERN,
  FEATURE_ID_PATTERN,
  FIELD_NAME_PATTERN,
  FORM_BIND_PATH_PATTERN,
  INPUT_FIELD_PATTERN,
  ITEM_BIND_PATH_PATTERN,
  LIMITS,
  MESSAGE_PATTERN,
  OPAQUE_ID_PATTERN,
  PAGE_SLUG_PATTERN,
  PANEL_ID_PATTERN,
  PRIMITIVE_NAME_PATTERN,
  PROBLEM_CODE_PATTERN,
  PROBLEM_TYPE_PATTERN,
  REASON_CODE_PATTERN,
  RECORD_ID_PATTERN,
  SLOT_BIND_PATH_PATTERN,
  TIMESTAMP_PATTERN,
  TRACE_ID_PATTERN,
  TRIGGER_ID_PATTERN,
  UI_PROTOCOL_VERSION,
} from './protocol.ts';
import type {
  BlockReason,
  ButtonInputValue,
  Condition,
  CreateRecord,
  CurrentRecord,
  DataRequestTemplate,
  DataSource,
  Expression,
  FieldError,
  FormSubmit,
  InputValue,
  JsonObject,
  JsonValue,
  KeyValueItem,
  Literal,
  QueryTemplate,
  RecordIdValue,
  RecordLocator,
  SelectOption,
  SlotResponseEnvelope,
  ThenAction,
  ThenActionValue,
  UiNode,
  UiTree,
  ValidPanel,
} from './protocol.ts';
import { formSteps, problemSteps, stepOutcomes } from './validate-steps.ts';
import type { StepChecks, StepOutcome } from './validate-steps.ts';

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

/** Per-tree state: declared data keys, record sources, node count, form and button ids. */
interface TreeScope {
  readonly declared: ReadonlySet<string>;
  /** The tree's record sources' locators, as canonical text, for `saveRecord`. */
  readonly records: ReadonlySet<string>;
  /** The data keys of the tree's record sources, for transition steps. */
  readonly recordKeys: ReadonlySet<string>;
  /** Form and button ids seen (one namespace). */
  readonly triggers: Set<string>;
  nodes: number;
  forms: number;
  buttons: number;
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

/** A `data.*` or `slot.*` binding (schema `binding`) whose data key the tree declares. */
function binding(value: PlainObject, path: string, scope: TreeScope): { bind: string } {
  if (bindMatching(value, ITEM_BIND_PATH_PATTERN) !== null) {
    throw new Invalid('bad_scope', `${path}/bind`, 'item.* binds are allowed only in list items');
  }
  if (bindMatching(value, FORM_BIND_PATH_PATTERN) !== null) {
    throw new Invalid('bad_scope', `${path}/bind`, 'form.* binds are allowed only in thenAction');
  }
  const bind = bindPath(value, path, BIND_PATH_PATTERN);
  const [root, key] = bind.split('.');
  if (root === 'data' && (key === undefined || !scope.declared.has(key))) {
    throw new Invalid('undeclared_data', `${path}/bind`, 'binding names an undeclared data key');
  }
  return { bind };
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
  return binding(value, path, scope);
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
  'link',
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

/** A record id: a literal record id or a `slot.*` binding. */
function recordId(value: unknown, path: string): RecordIdValue {
  if (isPlainObject(value)) return { bind: bindPath(value, path, SLOT_BIND_PATH_PATTERN) };
  return patterned(value, path, RECORD_ID_PATTERN, LIMITS.maxRecordIdLength);
}

/** `{ collection, id }`, in a `record` data source and in a form's `saveRecord`. */
function recordLocator(value: unknown, path: string): RecordLocator {
  const raw = object(value, path, 'record locator');
  keys(raw, path, ['collection', 'id'], []);
  return {
    collection: patterned(
      raw['collection'],
      `${path}/collection`,
      COLLECTION_NAME_PATTERN,
      LIMITS.maxNameLength,
    ),
    id: recordId(raw['id'], `${path}/id`),
  };
}

/** Canonical text of a record locator (both members are strings or a one-member object). */
export function locatorKey(locator: RecordLocator): string {
  return JSON.stringify([locator.collection, locator.id]);
}

/** An action input map (at `path`) whose values `check` validates. */
function actionInput<T>(
  value: unknown,
  path: string,
  check: (item: unknown, at: string) => T,
): Record<string, T> {
  const fields = boundedMap(value, path, 'input', LIMITS.maxInputFields, INPUT_FIELD_PATTERN);
  const out: Record<string, T> = {};
  for (const [field, item] of Object.entries(fields)) {
    out[field] = check(item, `${path}/${field}`);
  }
  return out;
}

/** A button input value: a literal or a `data.*` / `slot.*` binding. */
function buttonInputValue(value: unknown, path: string, scope: TreeScope): ButtonInputValue {
  if (!isPlainObject(value)) return literal(value, path);
  return binding(value, path, scope);
}

/**
 * A `thenAction` input value: a literal, a `slot.*` binding or a `form.<field>` binding naming
 * one of the form's own `fields`. Never `data.*` or `item.*`: the server maps the input from the
 * authoritative tree, the slot context and the submitted values only.
 */
function thenActionValue(
  value: unknown,
  path: string,
  fields: ReadonlySet<string>,
): ThenActionValue {
  if (!isPlainObject(value)) return literal(value, path);
  const form = bindMatching(value, FORM_BIND_PATH_PATTERN);
  if (form === null) return { bind: bindPath(value, path, SLOT_BIND_PATH_PATTERN) };
  keys(value, path, ['bind'], []);
  if (!fields.has(form.slice('form.'.length))) {
    throw new Invalid('bad_scope', `${path}/bind`, "form.* binds name one of the form's fields");
  }
  return { bind: form };
}

/** A form's `submit`, after its children (so `form.*` binds can be checked against its fields). */
function formSubmit(
  value: unknown,
  path: string,
  scope: TreeScope,
  fields: ReadonlySet<string>,
): FormSubmit {
  const raw = object(value, path, 'submit');
  keys(raw, path, [], ['saveRecord', 'createRecord', 'thenAction', 'steps']);
  if (raw['steps'] !== undefined) {
    if (Object.keys(raw).length > 1) {
      throw new Invalid('bad_scope', path, 'steps exclude saveRecord, createRecord and thenAction');
    }
    const checks = {
      ...STEP_CHECKS,
      binding: (v: PlainObject, at: string) => binding(v, at, scope),
    };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the validated shape
    return {
      steps: formSteps(checks, raw['steps'], `${path}/steps`, scope.recordKeys, fields),
    } as FormSubmit;
  }
  if (
    raw['saveRecord'] === undefined &&
    raw['createRecord'] === undefined &&
    raw['thenAction'] === undefined
  ) {
    throw new Invalid(
      'missing_field',
      path,
      'submit needs saveRecord or createRecord, thenAction, or both',
    );
  }
  if (raw['saveRecord'] !== undefined && raw['createRecord'] !== undefined) {
    throw new Invalid('bad_scope', path, 'a form either saves or creates a record, not both');
  }
  let saveRecord: RecordLocator | undefined;
  if (raw['saveRecord'] !== undefined) {
    const at = `${path}/saveRecord`;
    saveRecord = recordLocator(raw['saveRecord'], at);
    if (!scope.records.has(locatorKey(saveRecord))) {
      throw new Invalid('bad_scope', at, "saveRecord must equal one of the tree's record sources");
    }
  }
  let createRecord: CreateRecord | undefined;
  if (raw['createRecord'] !== undefined) {
    createRecord = createTarget(raw['createRecord'], `${path}/createRecord`, fields);
  }
  let thenAction: ThenAction | undefined;
  if (raw['thenAction'] !== undefined) {
    const at = `${path}/thenAction`;
    const call = object(raw['thenAction'], at, 'thenAction');
    keys(call, at, ['name', 'input'], []);
    thenAction = {
      name: patterned(
        call['name'],
        `${at}/name`,
        PRIMITIVE_NAME_PATTERN,
        LIMITS.maxPrimitiveNameLength,
      ),
      input: actionInput(call['input'], `${at}/input`, (item, where) =>
        thenActionValue(item, where, fields),
      ),
    };
  }
  return {
    ...(saveRecord === undefined ? {} : { saveRecord }),
    ...(createRecord === undefined ? {} : { createRecord }),
    ...(thenAction === undefined ? {} : { thenAction }),
  };
}

/** The primitive checks `validate-steps.ts` uses (`binding` is per tree). */
const STEP_CHECKS: StepChecks = {
  fail: (code, path, message) => {
    throw new Invalid(code, path, message);
  },
  object,
  array,
  keys,
  patterned,
  optionValue,
  literal,
  binding: (_value, path) => {
    throw new Invalid('bad_scope', path, 'no data bindings here');
  },
  isPlainObject,
  actionInput,
};

/** A literal-or-`slot.*` map of record fields: a query's `where`, a `createRecord`'s `set`. */
function fieldValues(
  value: unknown,
  path: string,
  what: string,
  max: number,
): Record<string, InputValue> {
  const map = boundedMap(value, path, what, max, FIELD_NAME_PATTERN);
  const out: Record<string, InputValue> = {};
  for (const [field, item] of Object.entries(map)) {
    out[field] = inputValue(item, `${path}/${field}`);
  }
  return out;
}

/**
 * A form's `createRecord`: `{ collection, set? }`, where no `set` field is also a field of the
 * form (the server takes `set` from its own tree, never from submitted values).
 */
function createTarget(value: unknown, path: string, fields: ReadonlySet<string>): CreateRecord {
  const raw = object(value, path, 'createRecord');
  keys(raw, path, ['collection'], ['set']);
  const collection = patterned(
    raw['collection'],
    `${path}/collection`,
    COLLECTION_NAME_PATTERN,
    LIMITS.maxNameLength,
  );
  if (raw['set'] === undefined) return { collection };
  const set = fieldValues(raw['set'], `${path}/set`, 'set', LIMITS.maxSetFields);
  for (const field of Object.keys(set)) {
    if (fields.has(field)) {
      throw new Invalid(
        'bad_scope',
        `${path}/set`,
        'a set field cannot also be a field of the form',
      );
    }
  }
  return { collection, set };
}

/** Registers a form or button id: one namespace per tree. */
function triggerId(value: unknown, path: string, scope: TreeScope): string {
  const id = patterned(value, path, TRIGGER_ID_PATTERN, LIMITS.maxIdLength);
  if (scope.triggers.has(id)) {
    throw new Invalid('duplicate_id', path, 'form and button ids are unique in a tree');
  }
  scope.triggers.add(id);
  return id;
}

/** Registers a field's name in its form: fields live only in forms, outside list items. */
function fieldName(raw: PlainObject, path: string, ctx: NodeContext): string {
  if (ctx.inList) throw new Invalid('bad_scope', path, 'fields cannot be inside list items');
  if (ctx.form === null) throw new Invalid('bad_scope', path, 'fields belong inside a form');
  const name = patterned(raw['name'], `${path}/name`, FIELD_NAME_PATTERN, LIMITS.maxNameLength);
  if (ctx.form.has(name)) {
    throw new Invalid('duplicate_id', `${path}/name`, 'field names are unique in a form');
  }
  ctx.form.add(name);
  if (ctx.form.size > LIMITS.maxFormFields) {
    throw new Invalid('too_many_items', path, `forms have at most ${LIMITS.maxFormFields} fields`);
  }
  return name;
}

function finiteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Invalid('bad_number', path, 'must be a finite number');
  }
  return value;
}

/** A select option value: 1 to 64 code points under the `message` character rules. */
function optionValue(value: unknown, path: string): string {
  const text = messageString(value, path);
  const length = codePointLength(text);
  if (length < 1 || length > LIMITS.maxOptionValueLength) {
    throw new Invalid(
      'bad_string',
      path,
      `option values have 1 to ${LIMITS.maxOptionValueLength} characters`,
    );
  }
  return text;
}

function selectOption(value: unknown, path: string): SelectOption {
  const raw = object(value, path, 'option');
  keys(raw, path, ['value', 'label'], []);
  return {
    value: optionValue(raw['value'], `${path}/value`),
    label: messageString(raw['label'], `${path}/label`),
  };
}

/**
 * A field's initial `value`: a `data.*` / `slot.*` binding, or a literal of the field's own kind
 * (`literalOf` returns it or throws).
 */
function fieldValue<T>(
  raw: PlainObject,
  path: string,
  scope: TreeScope,
  literalOf: (value: unknown, at: string) => T,
): { value?: T | { bind: string } } {
  const value = raw['value'];
  if (value === undefined) return {};
  const at = `${path}/value`;
  if (isPlainObject(value)) return { value: binding(value, at, scope) };
  return { value: literalOf(value, at) };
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
      const id = triggerId(raw['id'], `${path}/id`, scope);
      scope.forms += 1;
      if (scope.forms > LIMITS.maxForms) {
        throw new Invalid('too_many_items', path, `trees have at most ${LIMITS.maxForms} forms`);
      }
      const at = `${path}/children`;
      const fields = new Set<string>();
      const inner: NodeContext = { inList: false, form: fields };
      const children = bounded(raw['children'], at, 'children', LIMITS.maxFormChildren).map(
        (item, i) => child(item, `${at}/${i}`, inner),
      );
      const submit = formSubmit(raw['submit'], `${path}/submit`, scope, fields);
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
      const initial = fieldValue(raw, path, scope, (item, at) => {
        if (typeof item !== 'boolean') throw new Invalid('bad_type', at, 'must be a boolean');
        return item;
      });
      return { type, name, label, ...initial };
    }
    case 'input': {
      keys(raw, path, ['type', 'name', 'label', 'inputType'], ['maxLength', 'min', 'max', 'value']);
      const name = fieldName(raw, path, ctx);
      const label = messageString(raw['label'], `${path}/label`);
      const inputType = enumValue(raw['inputType'], `${path}/inputType`, INPUT_TYPES);
      if (inputType === 'text') {
        if (raw['min'] !== undefined || raw['max'] !== undefined) {
          throw new Invalid('unknown_key', path, 'min and max apply to number inputs only');
        }
        const initial = fieldValue(raw, path, scope, messageString);
        const maxLength = raw['maxLength'];
        if (maxLength === undefined) return { type, name, label, inputType, ...initial };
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
        return { type, name, label, inputType, maxLength, ...initial };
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
      };
    }
    case 'select': {
      keys(raw, path, ['type', 'name', 'label', 'options'], ['value']);
      const name = fieldName(raw, path, ctx);
      const label = messageString(raw['label'], `${path}/label`);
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
      return { type, name, label, options, ...initial };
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
        context[field] = expression(item, `${at}/${field}`, scope, ctx);
      }
      return { type, label, page, context };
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

/** A record query: `{ collection, where? (at most 2 fields), limit? (1 to 50) }`. */
function queryTemplate(value: unknown, path: string): QueryTemplate {
  const raw = object(value, path, 'query');
  keys(raw, path, ['collection'], ['where', 'limit']);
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
  const records = new Set<string>();
  const recordKeys = new Set<string>();
  for (const [key, source] of Object.entries(data)) {
    if (source !== undefined && isRecordSource(source)) {
      records.add(locatorKey(source.record));
      recordKeys.add(key);
    }
  }
  const scope: TreeScope = {
    declared: new Set(Object.keys(data)),
    records,
    recordKeys,
    triggers: new Set(),
    nodes: 0,
    forms: 0,
    buttons: 0,
  };
  const root = node(raw['root'], `${path}/root`, 1, scope, TOP_LEVEL);
  return { protocol: UI_PROTOCOL_VERSION, data, root };
}

// --- Records ------------------------------------------------------------------------------------

/** A safe integer of at least `min`. */
function safeInteger(value: unknown, path: string, min: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > LIMITS.maxSafeInteger
  ) {
    throw new Invalid('bad_number', path, `must be an integer from ${min} to 2^53 - 1`);
  }
  return value;
}

/**
 * A `feature-record`: `{ id, version, createdAt, updatedAt, updatedBy, body }`, closed, with
 * `updatedAt` not before `createdAt` and a body of at most 64 KiB canonical JSON.
 */
function featureRecord(value: unknown, path: string): JsonObject {
  const raw = object(value, path, 'record');
  keys(raw, path, ['id', 'version', 'createdAt', 'updatedAt', 'updatedBy', 'body'], []);
  patterned(raw['id'], `${path}/id`, RECORD_ID_PATTERN, LIMITS.maxRecordIdLength);
  safeInteger(raw['version'], `${path}/version`, 1);
  const created = patterned(raw['createdAt'], `${path}/createdAt`, TIMESTAMP_PATTERN, 24);
  const updated = patterned(raw['updatedAt'], `${path}/updatedAt`, TIMESTAMP_PATTERN, 24);
  if (updated < created) {
    throw new Invalid('bad_string', `${path}/updatedAt`, 'updatedAt is before createdAt');
  }
  patterned(raw['updatedBy'], `${path}/updatedBy`, OPAQUE_ID_PATTERN, LIMITS.maxOpaqueIdLength);
  if (!isJsonObject(raw['body'])) {
    throw new Invalid('bad_type', `${path}/body`, 'body must be a JSON object');
  }
  if (serializedBytes(raw['body']) > LIMITS.maxRecordBodyBytes) {
    throw new Invalid('too_large', `${path}/body`, 'record bodies are at most 64 KiB');
  }
  if (!isJsonObject(raw)) throw new Invalid('bad_type', path, 'record must be JSON');
  return raw;
}

/** A query's result: exactly `{ items, truncated }`, at most 50 valid `feature-record`s. */
function queryResult(value: unknown, path: string): JsonObject {
  const raw = object(value, path, 'query result');
  keys(raw, path, ['items', 'truncated'], []);
  const items = bounded(raw['items'], `${path}/items`, 'items', LIMITS.maxQueryLimit).map(
    (item, index) => featureRecord(item, `${path}/items/${index}`),
  );
  const truncated = raw['truncated'];
  if (typeof truncated !== 'boolean') {
    throw new Invalid('bad_type', `${path}/truncated`, 'truncated must be a boolean');
  }
  return { items, truncated };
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
 * Panel data by data key: exactly the tree's keys; a resource key holds a plain JSON object, a
 * record key a valid `feature-record` or `null` (no such record), a query key `{ items,
 * truncated }`.
 */
function panelData(
  value: unknown,
  declared: UiTree['data'],
  path: string,
): Readonly<Record<string, JsonObject | null>> {
  const data = object(value, `${path}/data`, 'data');
  const expected = Object.keys(declared);
  if (
    Object.keys(data).length !== expected.length ||
    !expected.every((key) => Object.hasOwn(data, key))
  ) {
    throw new Invalid('data_mismatch', `${path}/data`, "data keys must equal the tree's data keys");
  }
  const out: Record<string, JsonObject | null> = {};
  for (const key of expected) {
    const output = data[key];
    const at = `${path}/data/${key}`;
    if (isRecordSource(declared[key])) {
      out[key] = output === null ? null : featureRecord(output, at);
      continue;
    }
    if (isQuerySource(declared[key])) {
      out[key] = queryResult(output, at);
      continue;
    }
    if (!isJsonObject(output)) {
      throw new Invalid('bad_type', at, 'resource output must be a JSON object');
    }
    out[key] = output;
  }
  return out;
}

/** A slot-response panel (closed: no `forms`, `collections` or other members). */
function panel(value: unknown, path: string): ValidPanel {
  const raw = object(value, path, 'panel');
  keys(raw, path, ['feature', 'panelId', 'diagnosticId', 'tree', 'data'], []);
  const feature = patterned(
    raw['feature'],
    `${path}/feature`,
    FEATURE_ID_PATTERN,
    LIMITS.maxIdLength,
  );
  const panelId = patterned(
    raw['panelId'],
    `${path}/panelId`,
    PANEL_ID_PATTERN,
    LIMITS.maxIdLength,
  );
  const diagnosticId = patterned(
    raw['diagnosticId'],
    `${path}/diagnosticId`,
    DIAGNOSTIC_ID_PATTERN,
    32,
  );
  const validTree = tree(raw['tree'], `${path}/tree`);
  const data = panelData(raw['data'], validTree.data, path);
  return { feature, panelId, diagnosticId, tree: validTree, data };
}

/** Validates one panel of a slot response, including its tree and its data. */
export function validatePanel(value: unknown): ValidationResult<ValidPanel> {
  return run(() => panel(value, ''));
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
    for (const [index, entry] of panels.entries()) {
      if (!isPlainObject(entry)) continue;
      const id = JSON.stringify([entry['feature'], entry['panelId']]);
      if (seen.has(id)) {
        throw new Invalid('duplicate_panel', `/panels/${index}`, 'duplicate (feature, panelId)');
      }
      seen.add(id);
    }
    return { panels };
  });
}

/** A `panel` member of a submit answer: a valid slot-response panel or `null` (gone). */
function optionalPanel(value: unknown, path: string): ValidPanel | null {
  return value === null ? null : panel(value, path);
}

/** A valid `submit-response`: the refreshed panel, or `null` when it no longer renders. */
export interface ValidSubmitResponse {
  readonly panel: ValidPanel | null;
  /** A form's action sequence: every step, all succeeded (ADR-0018). */
  readonly steps?: readonly StepOutcome[];
}

/** Validates the `200` answer of the submit route (`submit-response`). */
export function validateSubmitResponse(value: unknown): ValidationResult<ValidSubmitResponse> {
  return run(() => {
    const raw = object(value, '', 'submit response');
    keys(raw, '', ['panel'], ['steps']);
    const refreshed = optionalPanel(raw['panel'], '/panel');
    if (raw['steps'] === undefined) return { panel: refreshed };
    const steps = stepOutcomes(STEP_CHECKS, raw['steps'], '/steps');
    if (steps.some((step) => step.state !== 'succeeded')) {
      throw new Invalid('bad_scope', '/steps', 'a submit-response lists only succeeded steps');
    }
    return { panel: refreshed, steps };
  });
}

/** A valid `submit-problem`, with its panel validated as a slot-response panel. */
export interface ValidSubmitProblem {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  readonly code: string;
  readonly traceId: string;
  readonly diagnosticId?: string;
  /** The refreshed panel: absent when the server could not build one, `null` when it is gone. */
  readonly panel?: ValidPanel | null;
  /** With `version_conflict` only: the stored record's version and body, `null` if gone. */
  readonly current?: CurrentRecord | null;
  /** With `invalid_values` only. */
  readonly errors?: readonly FieldError[];
  /** With `action_blocked` only. */
  readonly reasons?: readonly BlockReason[];
  /** With `sequence_incomplete` only (ADR-0018): what is known about the sequence. */
  readonly outcome?: 'partial' | 'unresolved';
  readonly steps?: readonly StepOutcome[];
}

function currentRecord(value: unknown, path: string): CurrentRecord | null {
  if (value === null) return null;
  const raw = object(value, path, 'current');
  keys(raw, path, ['version', 'value'], []);
  const version = safeInteger(raw['version'], `${path}/version`, 1);
  const body = raw['value'];
  if (!isJsonObject(body)) throw new Invalid('bad_type', `${path}/value`, 'must be a JSON object');
  return { version, value: body };
}

/** A non-empty array of at most `max` entries, each checked by `item`. */
function nonEmpty<T>(
  value: unknown,
  path: string,
  what: string,
  max: number,
  item: (entry: PlainObject, at: string) => T,
): T[] {
  const list = bounded(value, path, what, max);
  if (list.length === 0) throw new Invalid('too_many_items', path, `at least one ${what}`);
  return list.map((entry, index) =>
    item(object(entry, `${path}/${index}`, what), `${path}/${index}`),
  );
}

/**
 * Validates a non-`200` answer of the submit route (`submit-problem`, RFC 9457): the closed
 * member set, every pattern and bound, and the semantic rules (`current` exactly with
 * `version_conflict` and status 409, `errors` only with `invalid_values` and 422, `reasons` only
 * with `action_blocked`, a `panel` that passes the slot-response panel checks).
 */
export function validateSubmitProblem(value: unknown): ValidationResult<ValidSubmitProblem> {
  return run(() => {
    const raw = object(value, '', 'problem');
    keys(
      raw,
      '',
      ['type', 'title', 'status', 'detail', 'code', 'traceId'],
      ['diagnosticId', 'panel', 'current', 'errors', 'reasons', 'outcome', 'steps'],
    );
    const type = patterned(raw['type'], '/type', PROBLEM_TYPE_PATTERN, LIMITS.maxProblemTypeLength);
    const title = messageString(raw['title'], '/title');
    const status = raw['status'];
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599) {
      throw new Invalid('bad_number', '/status', 'status is an error status');
    }
    const detail = messageString(raw['detail'], '/detail');
    const code = patterned(raw['code'], '/code', PROBLEM_CODE_PATTERN, 64);
    const traceId = patterned(raw['traceId'], '/traceId', TRACE_ID_PATTERN, 32);
    const problem: {
      -readonly [K in keyof ValidSubmitProblem]: ValidSubmitProblem[K];
    } = { type, title, status, detail, code, traceId };
    if (raw['diagnosticId'] !== undefined) {
      problem.diagnosticId = patterned(
        raw['diagnosticId'],
        '/diagnosticId',
        DIAGNOSTIC_ID_PATTERN,
        32,
      );
    }
    if (Object.hasOwn(raw, 'panel')) problem.panel = optionalPanel(raw['panel'], '/panel');
    const sequence = problemSteps(STEP_CHECKS, raw, code);
    if (sequence) Object.assign(problem, sequence);
    const conflict = code === 'version_conflict';
    if (conflict !== Object.hasOwn(raw, 'current')) {
      throw new Invalid(
        'bad_scope',
        '/current',
        'current is present exactly with version_conflict',
      );
    }
    if (conflict) {
      if (status !== 409) throw new Invalid('bad_number', '/status', 'version_conflict is a 409');
      problem.current = currentRecord(raw['current'], '/current');
    }
    if (Object.hasOwn(raw, 'errors')) {
      if (code !== 'invalid_values' || status !== 422) {
        throw new Invalid('bad_scope', '/errors', 'errors only with invalid_values (422)');
      }
      problem.errors = nonEmpty(
        raw['errors'],
        '/errors',
        'errors',
        LIMITS.maxFieldErrors,
        (entry, at) => {
          keys(entry, at, ['field', 'message'], []);
          return {
            field: patterned(
              entry['field'],
              `${at}/field`,
              FIELD_NAME_PATTERN,
              LIMITS.maxNameLength,
            ),
            message: messageString(entry['message'], `${at}/message`),
          };
        },
      );
    }
    if (Object.hasOwn(raw, 'reasons')) {
      if (code !== 'action_blocked') {
        throw new Invalid('bad_scope', '/reasons', 'reasons only with action_blocked');
      }
      problem.reasons = nonEmpty(
        raw['reasons'],
        '/reasons',
        'reasons',
        LIMITS.maxBlockReasons,
        (entry, at) => {
          keys(entry, at, ['feature', 'code', 'message'], []);
          return {
            feature: patterned(
              entry['feature'],
              `${at}/feature`,
              FEATURE_ID_PATTERN,
              LIMITS.maxIdLength,
            ),
            code: patterned(entry['code'], `${at}/code`, REASON_CODE_PATTERN, 64),
            message: messageString(entry['message'], `${at}/message`),
          };
        },
      );
    }
    return problem;
  });
}

/** The panel's `diagnosticId` if present and well-formed, even when the rest is invalid. */
export function diagnosticIdOf(value: unknown): string | undefined {
  if (!isPlainObject(value)) return undefined;
  const id = value['diagnosticId'];
  return typeof id === 'string' && DIAGNOSTIC_ID_PATTERN.test(id) ? id : undefined;
}
