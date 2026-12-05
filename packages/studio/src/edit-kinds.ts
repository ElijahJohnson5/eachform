// The kinds of field "+ Field" offers, in plain words, and the record schema each adds (ADR-0035):
// the plain types every host takes, plus the dates, amounts, long text, choices and references
// the host's catalog supports. Pure.

import type { DraftOutline } from './types.ts';

/** One kind of field the form offers. `needs` says what else the form asks for. */
export interface FieldTypeOption {
  readonly value: string;
  readonly label: string;
  readonly needs?: 'currency' | 'choices';
}

/** What "+ Field" was given. */
export interface NewField {
  readonly label: string;
  readonly type: string;
  readonly required: boolean;
  /** ISO 4217 code, for an amount of money. */
  readonly currency?: string;
  /** The choices as the administrator wrote them, for a choice field. */
  readonly choices?: readonly string[];
}

/** Currencies the form offers first; any ISO 4217 code is valid. */
export const CURRENCIES = [
  'USD',
  'EUR',
  'GBP',
  'CAD',
  'AUD',
  'NZD',
  'CHF',
  'JPY',
  'SEK',
  'NOK',
  'DKK',
  'MXN',
  'BRL',
  'INR',
  'SGD',
  'ZAR',
] as const;

/** Most choices a new choice field takes in the form. */
export const MAX_CHOICES = 20;

/** The options "+ Field" offers for a host with `outline`'s field types and references. */
export function fieldTypeOptions(
  outline: Pick<DraftOutline, 'fieldTypes' | 'references'>,
): FieldTypeOption[] {
  const supported = new Set(outline.fieldTypes ?? []);
  const kinds = (kind: string): boolean => supported.has(kind);
  const options: FieldTypeOption[] = [{ value: 'text', label: 'Short text' }];
  options.push({ value: 'longText', label: 'Long text' });
  options.push({ value: 'number', label: 'Number' });
  options.push({ value: 'wholeNumber', label: 'Whole number' });
  if (kinds('money')) options.push({ value: 'money', label: 'Amount of money', needs: 'currency' });
  options.push({ value: 'yesNo', label: 'Yes or no' });
  if (outline.fieldTypes === undefined || kinds('enum')) {
    options.push({ value: 'choice', label: 'Choice from a list', needs: 'choices' });
  }
  if (kinds('date')) options.push({ value: 'date', label: 'Date' });
  if (kinds('dateTime')) options.push({ value: 'dateTime', label: 'Date and time' });
  if (kinds('reference')) {
    for (const reference of outline.references ?? []) {
      options.push({ value: `reference:${reference.entity}`, label: reference.label });
    }
  }
  return options;
}

/** A choice's stored value: lower case words joined by `_` (`Awaiting parts` → `awaiting_parts`). */
export function choiceValue(label: string): string {
  const value = label
    .normalize('NFKD')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '_')
    .replaceAll(/^_+|_+$/g, '')
    .slice(0, 64);
  return value === '' ? 'choice' : value;
}

/** The choices written one per line or separated by commas, trimmed, without repeats. */
export function choicesFrom(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of text.split(/[\n,]/)) {
    const label = part.trim().slice(0, 80);
    if (label === '' || seen.has(choiceValue(label))) continue;
    seen.add(choiceValue(label));
    out.push(label);
  }
  return out.slice(0, MAX_CHOICES);
}

/** The record schema of a new field, or `null` when the input is incomplete. */
export function schemaFor(
  input: NewField,
  outline: Pick<DraftOutline, 'fieldTypes'>,
): Readonly<Record<string, unknown>> | null {
  const supported = new Set(outline.fieldTypes ?? []);
  switch (input.type) {
    case 'text':
      return { type: 'string', maxLength: 200 };
    case 'longText':
      return supported.has('longText')
        ? { type: 'string', kind: 'longText', maxLength: 2000 }
        : { type: 'string', maxLength: 2000 };
    case 'number':
      return { type: 'number' };
    case 'wholeNumber':
      return { type: 'integer' };
    case 'yesNo':
      return { type: 'boolean' };
    case 'date':
    case 'dateTime':
      return { type: 'string', kind: input.type };
    case 'money':
      return input.currency !== undefined && /^[A-Z]{3}$/.test(input.currency)
        ? { type: 'integer', kind: 'money', currency: input.currency, minimum: 0 }
        : null;
    case 'choice': {
      const values = (input.choices ?? []).map(choiceValue);
      return values.length === 0 ? null : { type: 'string', enum: values };
    }
    default: {
      const entity = input.type.startsWith('reference:') ? input.type.slice(10) : '';
      return entity === '' ? null : { type: 'string', kind: 'reference', entity };
    }
  }
}

/** A currency's name in the viewer's language, e.g. "US Dollar (USD)". */
export function currencyName(code: string): string {
  try {
    const name = new Intl.DisplayNames(undefined, { type: 'currency' }).of(code);
    return name === undefined || name === code ? code : `${name} (${code})`;
  } catch {
    return code;
  }
}
