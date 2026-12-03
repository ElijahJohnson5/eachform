/**
 * Client-side validation of slot responses, panels and UI trees (ADR-0007 §5: "validated twice").
 *
 * The host server validates every tree before sending it; the renderer validates again so a bug
 * or a compromised server response can never reach React as anything but inert text. This is a
 * small hand-written validator on purpose: Ajv would multiply the browser bundle and compiles
 * validators with `new Function`, which a strict CSP forbids.
 *
 * Every object is closed (unknown keys are rejected), every enum and pattern is checked, and the
 * limits from the draft (node count, depth, condition depth, serialized size, string rules) are
 * enforced. Results carry a stable `code` and a JSON-pointer-like `path`, never data values.
 */

import {
  BIND_PATH_PATTERN,
  DATA_KEY_PATTERN,
  DIAGNOSTIC_ID_PATTERN,
  FEATURE_ID_PATTERN,
  LIMITS,
  MESSAGE_PATTERN,
  PANEL_ID_PATTERN,
  PRIMITIVE_NAME_PATTERN,
  UI_PROTOCOL_VERSION,
} from './protocol.ts';
import type {
  Condition,
  DataRequestTemplate,
  Expression,
  InputValue,
  JsonObject,
  JsonValue,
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
  | 'too_many_panels';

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

/** A user-visible literal under the protocol `message` rules (≤ 500 code points, no controls). */
function messageString(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new Invalid('bad_type', path, 'must be a string');
  if (!value.isWellFormed()) throw new Invalid('bad_string', path, 'contains a lone surrogate');
  if (codePointLength(value) > LIMITS.maxStringCodePoints) {
    throw new Invalid('bad_string', path, `longer than ${LIMITS.maxStringCodePoints} characters`);
  }
  if (!MESSAGE_PATTERN.test(value)) {
    throw new Invalid('bad_string', path, 'contains a forbidden control or format character');
  }
  return value;
}

// --- Expressions and conditions ----------------------------------------------------------------

function expression(value: unknown, path: string): Expression {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Invalid('bad_number', path, 'must be a finite number');
    return value;
  }
  if (typeof value === 'string') return messageString(value, path);
  if (isPlainObject(value)) {
    keys(value, path, ['bind'], []);
    const bind = value['bind'];
    if (typeof bind !== 'string' || !BIND_PATH_PATTERN.test(bind)) {
      throw new Invalid('bad_bind', `${path}/bind`, 'bind path must match (data|slot)(.name){1,6}');
    }
    return { bind };
  }
  throw new Invalid('bad_type', path, 'must be a literal or a binding');
}

const CONDITION_OPERATORS = ['eq', 'ne', 'gt', 'lt', 'truthy', 'not', 'all', 'any'] as const;
type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

function condition(value: unknown, path: string, depth: number): Condition {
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
      const pair = array(operand, at, op);
      if (pair.length !== 2) throw new Invalid('bad_condition', at, `${op} takes two operands`);
      const pairValue: [Expression, Expression] = [
        expression(pair[0], `${at}/0`),
        expression(pair[1], `${at}/1`),
      ];
      return op === 'eq' ? { eq: pairValue } : { ne: pairValue };
    }
    case 'gt':
    case 'lt': {
      const pair = array(operand, at, op);
      if (pair.length !== 2) throw new Invalid('bad_condition', at, `${op} takes two operands`);
      const bound = pair[1];
      if (typeof bound !== 'number' || !Number.isFinite(bound)) {
        throw new Invalid('bad_number', `${at}/1`, `${op} compares against a number literal`);
      }
      const pairValue: [Expression, number] = [expression(pair[0], `${at}/0`), bound];
      return op === 'gt' ? { gt: pairValue } : { lt: pairValue };
    }
    case 'truthy':
      return { truthy: expression(operand, at) };
    case 'not':
      return { not: condition(operand, at, depth + 1) };
    case 'all':
    case 'any': {
      const [first, ...rest] = array(operand, at, op).map((item, index) =>
        condition(item, `${at}/${index}`, depth + 1),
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

const NODE_TYPES = ['stack', 'text', 'badge', 'alert', 'keyValue', 'when'] as const;
const GAPS = ['sm', 'md', 'lg'] as const;
const TEXT_TONES = ['default', 'muted', 'strong'] as const;
const BADGE_TONES = ['neutral', 'success', 'warning', 'danger'] as const;
const ALERT_TONES = ['info', 'success', 'warning', 'danger'] as const;

interface Budget {
  nodes: number;
}

function node(value: unknown, path: string, depth: number, budget: Budget): UiNode {
  if (depth > LIMITS.maxDepth) {
    throw new Invalid('too_deep', path, `trees nest at most ${LIMITS.maxDepth} nodes deep`);
  }
  budget.nodes += 1;
  if (budget.nodes > LIMITS.maxNodes) {
    throw new Invalid('too_many_nodes', path, `trees have at most ${LIMITS.maxNodes} nodes`);
  }
  const raw = object(value, path, 'node');
  const type = enumValue(raw['type'], `${path}/type`, NODE_TYPES);
  switch (type) {
    case 'stack': {
      keys(raw, path, ['type', 'children'], ['gap']);
      const children = array(raw['children'], `${path}/children`, 'children').map((child, i) =>
        node(child, `${path}/children/${i}`, depth + 1, budget),
      );
      return raw['gap'] === undefined
        ? { type, children }
        : { type, children, gap: enumValue(raw['gap'], `${path}/gap`, GAPS) };
    }
    case 'text': {
      keys(raw, path, ['type', 'value'], ['tone']);
      const text = expression(raw['value'], `${path}/value`);
      return raw['tone'] === undefined
        ? { type, value: text }
        : { type, value: text, tone: enumValue(raw['tone'], `${path}/tone`, TEXT_TONES) };
    }
    case 'badge': {
      keys(raw, path, ['type', 'value'], ['tone']);
      const text = expression(raw['value'], `${path}/value`);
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
      const items = array(raw['items'], `${path}/items`, 'items').map((item, i) => {
        const at = `${path}/items/${i}`;
        const entry = object(item, at, 'item');
        keys(entry, at, ['label', 'value'], []);
        return {
          label: messageString(entry['label'], `${at}/label`),
          value: expression(entry['value'], `${at}/value`),
        };
      });
      return { type, items };
    }
    case 'when': {
      keys(raw, path, ['type', 'test', 'then'], ['else']);
      const test = condition(raw['test'], `${path}/test`, 1);
      const then = node(raw['then'], `${path}/then`, depth + 1, budget);
      // `then` is the wire name of the branch (draft §3); these objects are never awaited.
      return raw['else'] === undefined
        ? // oxlint-disable-next-line unicorn/no-thenable
          { type, test, then }
        : // oxlint-disable-next-line unicorn/no-thenable
          { type, test, then, else: node(raw['else'], `${path}/else`, depth + 1, budget) };
    }
    default:
      return unreachable(type);
  }
}

/** A resource input value: a literal or a `slot.*` binding (never `data.*`). */
function inputValue(value: unknown, path: string): InputValue {
  const result = expression(value, path);
  if (result !== null && typeof result === 'object' && !result.bind.startsWith('slot.')) {
    throw new Invalid('bad_bind', `${path}/bind`, 'resource inputs bind slot.* only');
  }
  return result;
}

function dataRequests(value: unknown, path: string): UiTree['data'] {
  const data = object(value, path, 'data');
  const out: Record<string, DataRequestTemplate> = {};
  for (const [name, request] of Object.entries(data)) {
    if (!DATA_KEY_PATTERN.test(name) || name.length > 64) {
      throw new Invalid('bad_string', path, 'invalid data name');
    }
    const at = `${path}/${name}`;
    const entry = object(request, at, 'data request');
    keys(entry, at, ['resource', 'input'], []);
    const resource = patterned(entry['resource'], `${at}/resource`, PRIMITIVE_NAME_PATTERN, 128);
    // The runtime substitutes the bindings; the browser only checks the template's shape.
    const input: Record<string, InputValue> = {};
    for (const [field, item] of Object.entries(object(entry['input'], `${at}/input`, 'input'))) {
      input[field] = inputValue(item, `${at}/input/${field}`);
    }
    out[name] = { resource, input };
  }
  return out;
}

const encoder = new TextEncoder();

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
  const data = dataRequests(raw['data'], `${path}/data`);
  const root = node(raw['root'], `${path}/root`, 1, { nodes: 0 });
  return { protocol: UI_PROTOCOL_VERSION, data, root };
}

// --- Public entry points -----------------------------------------------------------------------

/** Validates a `ui-tree` document (draft §3) and returns a normalized copy. */
export function validateTree(value: unknown): ValidationResult<UiTree> {
  return run(() => tree(value, ''));
}

/** Validates one panel of a slot response (draft §4), including its tree. */
export function validatePanel(value: unknown): ValidationResult<ValidPanel> {
  return run(() => {
    const raw = object(value, '', 'panel');
    keys(raw, '', ['feature', 'panelId', 'diagnosticId', 'tree', 'data'], []);
    const feature = patterned(raw['feature'], '/feature', FEATURE_ID_PATTERN, 64);
    const panelId = patterned(raw['panelId'], '/panelId', PANEL_ID_PATTERN, 64);
    const diagnosticId = patterned(raw['diagnosticId'], '/diagnosticId', DIAGNOSTIC_ID_PATTERN, 32);
    const validTree = tree(raw['tree'], '/tree');
    return { feature, panelId, diagnosticId, tree: validTree, data: panelData(raw['data']) };
  });
}

/** Resource outputs by data key: each one a plain JSON object. */
function panelData(value: unknown): Readonly<Record<string, JsonObject>> {
  const data = object(value, '/data', 'data');
  const out: Record<string, JsonObject> = {};
  for (const [key, output] of Object.entries(data)) {
    // The key is not echoed: it may be hostile text.
    if (!isJsonObject(output))
      throw new Invalid('bad_type', '/data', 'resource output must be a JSON object');
    out[key] = output;
  }
  return out;
}

/**
 * Validates the envelope of the same-origin route's response. Panels are only checked to be an
 * array here; each one is validated on its own so one bad panel cannot hide the others.
 */
export function validateSlotResponse(value: unknown): ValidationResult<SlotResponseEnvelope> {
  return run(() => {
    const raw = object(value, '', 'slot response');
    keys(raw, '', ['panels'], []);
    const panels = array(raw['panels'], '/panels', 'panels');
    if (panels.length > LIMITS.maxPanels) {
      throw new Invalid('too_many_panels', '/panels', `at most ${LIMITS.maxPanels} panels`);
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
