'use client';

// Form fields: collecting and initialising them, checking their values, the submitter of a
// form and the `Field` node.

import { walkFormRules } from '@eachform/protocol/values';
import type { FormRules } from '@eachform/protocol/values';
import { createContext, use } from 'react';
import type { Context, ReactNode } from 'react';

import type { FormSubmission, PageFormSubmission, SubmitOutcome } from './client.ts';
import type { HostComponents } from './components.tsx';
import { evaluate } from './expressions.ts';
import type { Scope } from './expressions.ts';
import { TEXT } from './form-runtime.ts';
import type { PanelRuntime } from './form-runtime.ts';
import { KindField, checkKindValue, initialKindValue } from './kind-fields.tsx';
import { LIMITS } from './protocol.ts';
import type { FieldNode, FormNode, JsonObject, JsonValue, UiNode, ValidPanel } from './protocol.ts';
import { transitionVersion } from './sequence-resume.ts';
import { isRecordSource, locatorKey } from './validate.ts';

/** A field's raw control value: text for inputs and selects, a boolean for checkboxes. */
type RawValue = string | boolean;

/** Every field of a form, in tree order (both branches of a `when`). */
export function collectFields(nodes: readonly UiNode[]): FieldNode[] {
  const out: FieldNode[] = [];
  const walk = (node: UiNode): void => {
    switch (node.type) {
      case 'checkbox':
      case 'input':
      case 'select':
      case 'dateInput':
      case 'dateTimeInput':
      case 'moneyInput':
      case 'textArea':
      case 'referenceSelect':
        out.push(node);
        return;
      case 'stack':
        node.children.forEach(walk);
        return;
      case 'when':
        walk(node.then);
        if (node.else !== undefined) walk(node.else);
        return;
      default:
        // Lists, forms and buttons hold no fields of this form (the validator ensures it).
        return;
    }
  };
  nodes.forEach(walk);
  return out;
}

/** The control value a field starts with, from its `value` expression. */
export function initialValue(field: FieldNode, scope: Scope): RawValue {
  if (field.type !== 'checkbox' && field.type !== 'input' && field.type !== 'select') {
    return initialKindValue(field, scope);
  }
  const value: JsonValue = field.value === undefined ? null : evaluate(field.value, scope);
  switch (field.type) {
    case 'checkbox':
      return value === true;
    case 'select':
      return typeof value === 'string' && field.options.some((option) => option.value === value)
        ? value
        : '';
    default:
      if (field.inputType === 'number') return typeof value === 'number' ? String(value) : '';
      return typeof value === 'string' ? value : '';
  }
}

export function initialValues(
  fields: readonly FieldNode[],
  scope: Scope,
): Record<string, RawValue> {
  return Object.fromEntries(fields.map((field) => [field.name, initialValue(field, scope)]));
}

function codePoints(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

export interface CheckedValues {
  /** Values to submit by field name. Empty numbers and unselected selects are left out. */
  readonly values: JsonObject;
  /** Error text by field name. */
  readonly errors: Readonly<Record<string, string>>;
}

/**
 * The browser-side checks, mirroring the field constraints: number syntax and `min`/`max`,
 * text length (`maxLength`, default 500 characters), select values among the options, and the
 * field kinds' rules (ADR-0035; reference options from `scope`). A convenience for the user
 * only; the server checks the values again. With `clearEmpty` (a form saving a record), an
 * empty date, date-time, amount or reference submits `null`, which removes a stored value (the
 * server refuses it for a required field); otherwise it is left out.
 */
export function checkValues(
  fields: readonly FieldNode[],
  raw: Readonly<Record<string, RawValue>>,
  scope: Scope = { data: {}, slot: {} },
  clearEmpty = false,
): CheckedValues {
  const values: Record<string, JsonValue> = {};
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const value = raw[field.name];
    if (field.type === 'checkbox') {
      values[field.name] = value === true;
      continue;
    }
    const text = typeof value === 'string' ? value : '';
    if (field.type !== 'input' && field.type !== 'select') {
      const checked = checkKindValue(field, text, scope);
      if ('error' in checked) errors[field.name] = checked.error;
      else if ('value' in checked) values[field.name] = checked.value;
      else if (clearEmpty) values[field.name] = null;
      continue;
    }
    if (field.type === 'select') {
      if (text === '') continue;
      if (field.options.some((option) => option.value === text)) values[field.name] = text;
      else errors[field.name] = TEXT.chooseOption;
      continue;
    }
    if (field.inputType === 'text') {
      const max = field.maxLength ?? LIMITS.maxInputLength;
      if (codePoints(text) > max) errors[field.name] = TEXT.tooLong(max);
      else values[field.name] = text;
      continue;
    }
    if (text.trim() === '') continue;
    const number = Number(text);
    if (!Number.isFinite(number)) errors[field.name] = TEXT.enterNumber;
    else if (field.min !== undefined && number < field.min)
      errors[field.name] = TEXT.atLeast(field.min);
    else if (field.max !== undefined && number > field.max)
      errors[field.name] = TEXT.atMost(field.max);
    else values[field.name] = number;
  }
  return { values, errors };
}

/**
 * A field's current value as the form's conditions and computed values read it (ADR-0037): what
 * the form would submit for it, `null` when it is empty or not a valid value yet.
 */
export function liveValue(field: FieldNode, raw: RawValue | undefined, scope: Scope): JsonValue {
  if (field.type === 'checkbox') return raw === true;
  return checkValues([field], { [field.name]: raw ?? '' }, scope).values[field.name] ?? null;
}

/**
 * Which fields are shown and required with the form's current values (ADR-0037), by the same
 * walk the host SDK checks submits with.
 */
export function formRules(
  form: FormNode,
  raw: Readonly<Record<string, RawValue>>,
  scope: Scope,
): FormRules {
  const base = { data: scope.data, slot: scope.slot, ...(scope.now ? { now: scope.now } : {}) };
  return walkFormRules(form.children, base, (field) => liveValue(field, raw[field.name], scope));
}

/**
 * `expectedVersion` for a submission: the `version` of the record bound by the record source
 * that the form's `saveRecord` equals, or `null` when it bound `null` (no record yet).
 * `undefined` when the form saves no record, including a form that creates one with
 * `createRecord` (the request then has no `expectedVersion`).
 */
export function expectedVersionFor(form: FormNode, panel: ValidPanel): number | null | undefined {
  if (form.submit.steps !== undefined) return transitionVersion(form, panel);
  const target = form.submit.saveRecord;
  if (target === undefined) return undefined;
  const wanted = locatorKey(target);
  for (const [key, source] of Object.entries(panel.tree.data)) {
    if (isRecordSource(source) && locatorKey(source.record) === wanted) {
      const record = panel.data[key];
      const version = record?.['version'];
      return typeof version === 'number' ? version : null;
    }
  }
  return null;
}

/** The `expectedVersion` member of a submission: left out when the form saves no record. */
function versionMember(expectedVersion: number | null | undefined): {
  expectedVersion?: number | null;
} {
  return expectedVersion === undefined ? {} : { expectedVersion };
}

type Submitter = (
  formId: string,
  values: JsonObject,
  expectedVersion: number | null | undefined,
  idempotencyKey?: string,
) => Promise<SubmitOutcome>;

/**
 * How a form of this panel submits: to the page submit route for a page, to the slot submit
 * route otherwise; `undefined` when the client cannot submit.
 */
export function submitterFor(runtime: PanelRuntime): Submitter | undefined {
  const { client, page, panel, slotContext } = runtime;
  if (page !== undefined) {
    const submitPageForm = client.submitPageForm?.bind(client);
    if (submitPageForm === undefined) return undefined;
    return (formId, values, expectedVersion, idempotencyKey) => {
      const submission: PageFormSubmission = {
        surface: page.surface,
        slug: page.slug,
        pageContext: slotContext,
        feature: panel.feature,
        pageId: panel.panelId,
        formId,
        values,
        ...versionMember(expectedVersion),
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      };
      return submitPageForm(submission);
    };
  }
  const submitForm = client.submitForm?.bind(client);
  if (submitForm === undefined) return undefined;
  return (formId, values, expectedVersion) => {
    const submission: FormSubmission = {
      slot: runtime.slot,
      slotContext,
      feature: panel.feature,
      panelId: panel.panelId,
      formId,
      values,
      ...versionMember(expectedVersion),
    };
    return submitForm(submission);
  };
}

export interface FormState {
  readonly domId: string;
  readonly values: Readonly<Record<string, RawValue>>;
  readonly errors: Readonly<Record<string, string>>;
  readonly pending: boolean;
  readonly setValue: (name: string, value: RawValue) => void;
  /** Shown, hidden and required fields, and `form.*` as displays read it (ADR-0037). */
  readonly rules: FormRules;
}

export const FormContext: Context<FormState | null> = createContext<FormState | null>(null);

export const fieldId = (domId: string, name: string): string => `${domId}-field-${name}`;

/** One form field, bound to the enclosing form's state. */
export function Field({
  field,
  components,
  scope,
}: {
  readonly field: FieldNode;
  readonly components: HostComponents;
  /** What reference fields read their options from. */
  readonly scope: Scope;
}): ReactNode {
  const form = use(FormContext);
  // Unreachable for validated trees: fields only exist inside forms.
  if (form === null) return null;
  const id = fieldId(form.domId, field.name);
  const error = form.errors[field.name];
  const common = {
    id,
    name: field.name,
    label: field.label,
    disabled: form.pending,
    required: form.rules.required.has(field.name),
    errorId: `${id}-error`,
    ...(error === undefined ? {} : { error }),
  };
  const value = form.values[field.name];
  const setValue = (next: RawValue): void => form.setValue(field.name, next);
  switch (field.type) {
    case 'checkbox': {
      const { Checkbox } = components;
      return <Checkbox {...common} checked={value === true} onChange={setValue} />;
    }
    case 'input': {
      const { Input } = components;
      return (
        <Input
          {...common}
          inputType={field.inputType}
          value={typeof value === 'string' ? value : ''}
          onChange={setValue}
          {...(field.inputType === 'text'
            ? field.maxLength === undefined
              ? {}
              : { maxLength: field.maxLength }
            : {
                ...(field.min === undefined ? {} : { min: field.min }),
                ...(field.max === undefined ? {} : { max: field.max }),
              })}
        />
      );
    }
    case 'select': {
      const { Select } = components;
      return (
        <Select
          {...common}
          value={typeof value === 'string' ? value : ''}
          options={field.options}
          placeholder={TEXT.placeholder}
          onChange={setValue}
        />
      );
    }
    default:
      return (
        <KindField
          field={field}
          common={common}
          value={typeof value === 'string' ? value : ''}
          setValue={setValue}
          components={components}
          scope={scope}
        />
      );
  }
}
