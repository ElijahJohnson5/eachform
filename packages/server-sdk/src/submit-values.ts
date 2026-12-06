// Submitted values and record writes: field checks, action input mapping, attempt tags and
// feature store failures.

import { createHash } from 'node:crypto';

import { canonicalize, isKindField } from '@eachform/protocol';
import type { FieldError, FormNode } from '@eachform/protocol';
import {
  VALUE_TEXT,
  isFilled,
  kindValueProblem,
  referenceChoices,
  walkFormRules,
} from '@eachform/protocol/values';
import type { EvalValue, ReferenceChoice, RequestDay } from '@eachform/protocol/values';

import { RouteError } from './browser-route.ts';
import type { JsonObject, JsonValue } from './json-data.ts';
import { describeError } from './logger.ts';
import { evaluate, formFields } from './panels.ts';
import type { FieldNode } from './panels.ts';
import { StorageError } from './storage/errors.ts';
import type { FeatureRecord } from './storage/record.ts';
import { InvalidValues } from './submit-problems.ts';

const DEFAULT_MAX_TEXT = 500;

/**
 * The options of a reference field (ADR-0035) from the page's data as this server just resolved
 * it, never from the browser: a value outside them is refused.
 */
function choicesOf(field: FieldNode, data: Readonly<Record<string, unknown>>): ReferenceChoice[] {
  if (field.type !== 'referenceSelect') return [];
  const { items, value, label } = field.options;
  return referenceChoices(evaluate(items, { data }), value, label);
}

/** Why a value does not fit its field, as plain text for the user (never the value). */
function fieldProblem(
  field: FieldNode,
  value: JsonValue,
  data: Readonly<Record<string, unknown>>,
): string | undefined {
  // The rules the renderer applies too (`@eachform/protocol/values`).
  if (isKindField(field)) return kindValueProblem(field, value, choicesOf(field, data));
  if (field.type === 'checkbox')
    return typeof value === 'boolean' ? undefined : 'Must be checked or unchecked.';
  if (field.type === 'select') {
    return typeof value === 'string' && field.options.some((option) => option.value === value)
      ? undefined
      : 'Choose one of the options.';
  }
  if (field.inputType === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'Must be a number.';
    if (field.min !== undefined && value < field.min) return `Must be at least ${field.min}.`;
    if (field.max !== undefined && value > field.max) return `Must be at most ${field.max}.`;
    return undefined;
  }
  if (typeof value !== 'string') return 'Must be text.';
  const max = field.maxLength ?? DEFAULT_MAX_TEXT;
  // Code points, as JSON Schema `maxLength` counts them.
  // oxlint-disable-next-line typescript/no-misused-spread -- code points on purpose
  return [...value].length > max ? `Must be at most ${max} characters.` : undefined;
}

/** Fields whose emptied control submits `null` to clear a stored value (ADR-0035). */
const CLEARABLE: ReadonlySet<FieldNode['type']> = new Set([
  'dateInput',
  'dateTimeInput',
  'moneyInput',
  'referenceSelect',
]);

/** Checked values, and the fields the submit clears (`null`: removed from a saved record). */
export interface CheckedSubmission {
  readonly values: JsonObject;
  readonly cleared: readonly string[];
  /** Fields that were hidden (ADR-0037): any value sent for them was ignored. */
  readonly hidden: readonly string[];
}

/**
 * What a form's conditions read besides its own values (ADR-0037): the validated slot or route
 * context and the request's day this server computed for the panel. Never the browser's.
 */
export interface RuleScope {
  readonly slot: Readonly<Record<string, unknown>>;
  readonly now?: RequestDay | undefined;
}

/**
 * The submitted values, accepted only for the form's own fields and typed like them. `data` is
 * the panel's data as the render gate just resolved it on this server: a reference field accepts
 * only an id among its options there (none without it: fail closed). `null` clears a date,
 * date-time, amount or reference field; the record schema then decides whether it may be empty
 * (a required field may not).
 *
 * The form's rules (ADR-0037) are applied exactly as the renderer applies them
 * (`walkFormRules`): a value sent for a field that is hidden is ignored (not checked, not
 * written, so a stored value stays), and a shown field whose `requiredWhen` holds must be filled
 * in ("This field is required.").
 *
 * @throws {RouteError} `invalid_values` (with field errors)
 */
export function checkSubmission(
  form: FormNode,
  values: Readonly<Record<string, JsonValue | undefined>>,
  data: Readonly<Record<string, unknown>> = {},
  rules: RuleScope = { slot: {} },
): CheckedSubmission {
  const names = new Set(formFields(form).map((field) => field.name));
  for (const name of Object.keys(values)) {
    // A name the form does not have: refuse the whole submit without naming it back.
    if (!names.has(name))
      throw new RouteError('invalid_values', `${name} is not a field of form ${form.id}`);
  }
  const accepted: JsonObject = {};
  const cleared: string[] = [];
  const errors: FieldError[] = [];
  const walked = walkFormRules(
    form.children,
    // Server-resolved data and the validated context only, never the browser's.
    { data, slot: rules.slot, ...(rules.now ? { now: rules.now } : {}) },
    (field): EvalValue => {
      const value = values[field.name];
      if (value === undefined) return null; // parsed JSON never holds undefined
      if (value === null && CLEARABLE.has(field.type)) {
        cleared.push(field.name);
        return null;
      }
      const message = fieldProblem(field, value, data);
      if (message) {
        errors.push({ field: field.name, message });
        return null;
      }
      accepted[field.name] = value;
      return value;
    },
  );
  for (const name of walked.required) {
    if (!isFilled(walked.values[name]) && !errors.some((error) => error.field === name)) {
      errors.push({ field: name, message: VALUE_TEXT.required });
    }
  }
  if (errors.length > 0) {
    const order = walked.shown;
    errors.sort((a, b) => order.indexOf(a.field) - order.indexOf(b.field));
    throw new InvalidValues(`fields ${errors.map((error) => error.field).join(', ')}`, errors);
  }
  return { values: accepted, cleared, hidden: [...walked.hidden] };
}

/**
 * The submitted values of {@link checkSubmission}, without the cleared fields: what a form that
 * creates, or replaces, a whole record writes.
 *
 * @throws {RouteError} `invalid_values` (with field errors)
 */
export function checkValues(
  form: FormNode,
  values: Readonly<Record<string, JsonValue | undefined>>,
  data: Readonly<Record<string, unknown>> = {},
  rules: RuleScope = { slot: {} },
): JsonObject {
  return checkSubmission(form, values, data, rules).values;
}

const FIELD_PATH = /^\/([a-z][a-zA-Z0-9]{0,31})(?:\/|$)/;
const REQUIRED = /^\/? ?must have required property '([a-z][a-zA-Z0-9]{0,31})'$/;

/**
 * Field errors from the record schema's validation details (`/path message`), for the fields
 * they name. Messages are the SDK's own; schema messages and values are never echoed.
 */
function schemaFieldErrors(details: readonly string[], form: FormNode): FieldError[] {
  const fields = new Set(formFields(form).map((field) => field.name));
  const errors = new Map<string, string>();
  for (const detail of details) {
    const [path = '', ...rest] = detail.split(' ');
    const required = REQUIRED.exec(`${path} ${rest.join(' ')}`.trim());
    const field = required?.[1] ?? FIELD_PATH.exec(path)?.[1];
    if (field === undefined || !fields.has(field) || errors.has(field)) continue;
    errors.set(field, required ? 'This field is required.' : 'This value is not allowed.');
  }
  return [...errors].map(([field, message]) => ({ field, message }));
}

/** Maps an action input template (literals and bindings) against trusted sources. */
export function mapInput(
  template: Readonly<Record<string, unknown>>,
  sources: Readonly<Record<string, unknown>>,
): JsonObject {
  return Object.fromEntries(
    Object.entries(template).map(([field, expression]) => [field, evaluate(expression, sources)]),
  );
}

/**
 * The tag a write stores for its attempt: a digest of the attempt's idempotency key (domain
 * separated, so the key itself is never stored next to the record).
 */
export function attemptTag(idempotencyKey: string): string {
  return createHash('sha256').update(`eachform.submit.attempt\n${idempotencyKey}`).digest('hex');
}

/**
 * Whether `current` is exactly this write already done: a transport retry of **the same
 * attempt** (same idempotency key, WP-P2R finding 5), not merely the same values. A second
 * attempt with a new key on a stale version is a conflict like anyone else's.
 */
export function sameWrite(
  current: FeatureRecord | null,
  expectedVersion: number | null,
  actorId: string,
  body: JsonObject,
  attempt: string,
): boolean {
  return (
    current !== null &&
    current.version === (expectedVersion ?? 0) + 1 &&
    current.updatedBy === actorId &&
    current.attempt === attempt &&
    canonicalize(current.body) === canonicalize(body)
  );
}

/**
 * Maps a feature store failure on the submit path to the route's answer.
 *
 * - `invalid_record`, `record_too_large`: 422 `invalid_values` (field errors where the schema
 *   names a field of the form)
 * - `record_limit`: 409 `record_limit`
 * - `busy`: 503 `busy` (retry)
 * - anything else (an incompatible or invalid collection, a corrupt stored record, a backend
 *   failure): 500 `internal`; the panel's own read would have dropped it
 */
export function storageFailure(error: unknown, form: FormNode): RouteError {
  if (!(error instanceof StorageError)) {
    return new RouteError('unavailable', `record write ${describeError(error)}`, 'error');
  }
  switch (error.code) {
    case 'invalid_record':
      return new InvalidValues('record schema', schemaFieldErrors(error.details, form));
    case 'record_too_large':
      return new InvalidValues('record too large', []);
    case 'record_limit':
      return new RouteError('record_limit', error.message);
    case 'busy':
      return new RouteError('busy', error.message, 'warn');
    default:
      return new RouteError('internal', `record ${error.code}: ${error.message}`, 'error');
  }
}
