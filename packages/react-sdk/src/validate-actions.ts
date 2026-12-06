// Node vocabulary, record locators, action inputs, form submits, create targets and form fields
// of a UI tree.

import {
  COLLECTION_NAME_PATTERN,
  FIELD_NAME_PATTERN,
  FORM_BIND_PATH_PATTERN,
  INPUT_FIELD_PATTERN,
  LIMITS,
  PRIMITIVE_NAME_PATTERN,
  RECORD_ID_PATTERN,
  SLOT_BIND_PATH_PATTERN,
  TRIGGER_ID_PATTERN,
} from './protocol.ts';
import type {
  ButtonInputValue,
  CreateRecord,
  FormSubmit,
  InputValue,
  KeyValueItem,
  RecordIdValue,
  RecordLocator,
  SelectOption,
  ThenAction,
  ThenActionValue,
} from './protocol.ts';
import {
  bindMatching,
  bindPath,
  binding,
  condition,
  expression,
  inputValue,
  literal,
} from './validate-expressions.ts';
import type { NodeContext, TreeScope } from './validate-expressions.ts';
import {
  Invalid,
  array,
  boundedMap,
  codePointLength,
  isPlainObject,
  keys,
  messageString,
  object,
  patterned,
} from './validate-primitives.ts';
import type { PlainObject } from './validate-primitives.ts';
import { formSteps } from './validate-steps.ts';
import type { StepChecks } from './validate-steps.ts';

export const NODE_TYPES = [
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
  // Field kinds (ADR-0035, `validate-kinds.ts`).
  'dateInput',
  'dateTimeInput',
  'moneyInput',
  'textArea',
  'referenceSelect',
  'summary',
  'board',
  // Region layouts (ADR-0031, `validate-region.ts` checks where they may appear).
  'hostBlock',
  'columns',
] as const;
export const GAPS = ['sm', 'md', 'lg'] as const;
export const TEXT_TONES = ['default', 'muted', 'strong'] as const;
export const BADGE_TONES = ['neutral', 'success', 'warning', 'danger'] as const;
export const ALERT_TONES = ['info', 'success', 'warning', 'danger'] as const;
export const INPUT_TYPES = ['text', 'number'] as const;

export function keyValueItem(
  value: unknown,
  path: string,
  scope: TreeScope,
  ctx: NodeContext,
  /** The `format` parser (`validate-kinds.ts`, ADR-0035). */
  valueFormat: (
    value: unknown,
    path: string,
    scope: TreeScope,
  ) => NonNullable<KeyValueItem['format']>,
): KeyValueItem {
  const entry = object(value, path, 'item');
  keys(entry, path, ['label', 'value'], ['format', 'when']);
  const item = {
    label: messageString(entry['label'], `${path}/label`),
    value: expression(entry['value'], `${path}/value`, scope, ctx),
    // A row shown only when its condition holds (ADR-0037).
    ...(entry['when'] === undefined
      ? {}
      : { when: condition(entry['when'], `${path}/when`, 1, scope, ctx) }),
  };
  return entry['format'] === undefined
    ? item
    : { ...item, format: valueFormat(entry['format'], `${path}/format`, scope) };
}

/** A record id: a literal record id or a `slot.*` binding. */
function recordId(value: unknown, path: string): RecordIdValue {
  if (isPlainObject(value)) return { bind: bindPath(value, path, SLOT_BIND_PATH_PATTERN) };
  return patterned(value, path, RECORD_ID_PATTERN, LIMITS.maxRecordIdLength);
}

/** `{ collection, id }`, in a `record` data source and in a form's `saveRecord`. */
export function recordLocator(value: unknown, path: string): RecordLocator {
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
export function actionInput<T>(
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
export function buttonInputValue(value: unknown, path: string, scope: TreeScope): ButtonInputValue {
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
export function formSubmit(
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
export const STEP_CHECKS: StepChecks = {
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
export function fieldValues(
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
export function triggerId(value: unknown, path: string, scope: TreeScope): string {
  const id = patterned(value, path, TRIGGER_ID_PATTERN, LIMITS.maxIdLength);
  if (scope.triggers.has(id)) {
    throw new Invalid('duplicate_id', path, 'form and button ids are unique in a tree');
  }
  scope.triggers.add(id);
  return id;
}

/** Registers a field's name in its form: fields live only in forms, outside list items. */
export function fieldName(raw: PlainObject, path: string, ctx: NodeContext): string {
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

export function finiteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Invalid('bad_number', path, 'must be a finite number');
  }
  return value;
}

/** A select option value: 1 to 64 code points under the `message` character rules. */
export function optionValue(value: unknown, path: string): string {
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

export function selectOption(value: unknown, path: string): SelectOption {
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
export function fieldValue<T>(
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
