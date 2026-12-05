'use client';

// The field kinds of ADR-0035 in a form: their starting control text, the browser-side checks
// (the very rules the host SDK applies again, from `@eachform/protocol/values`) and the field
// component. Control values are text; the submitted value is a calendar date, a UTC instant,
// integer minor units, text or an entity id.

import {
  DEFAULT_TEXT_AREA_LENGTH,
  VALUE_TEXT,
  currencyDigits,
  instantToLocalInput,
  isCalendarDate,
  kindValueProblem,
  localInputToInstant,
  moneyInputText,
  parseMoney,
  referenceChoices,
} from '@eachform/protocol/values';
import type { ReferenceChoice } from '@eachform/protocol/values';
import type { ReactNode } from 'react';

import type { FieldProps, HostComponents } from './component-props.ts';
import { evaluate } from './expressions.ts';
import type { Scope } from './expressions.ts';
import { TEXT } from './form-runtime.ts';
import type { JsonValue, KindFieldNode, ReferenceOptions } from './protocol.ts';

/** The options of a reference field (or format) from the data the page read. */
export function choicesOf(options: ReferenceOptions, scope: Scope): ReferenceChoice[] {
  return referenceChoices(evaluate(options.items, scope), options.value, options.label);
}

/** The control text a kinded field starts with, from its `value` expression. */
export function initialKindValue(field: KindFieldNode, scope: Scope): string {
  const value: JsonValue = field.value === undefined ? null : evaluate(field.value, scope);
  switch (field.type) {
    case 'dateInput':
      return isCalendarDate(value) ? value : '';
    case 'dateTimeInput':
      return instantToLocalInput(value);
    case 'moneyInput':
      return typeof value === 'number' && Number.isSafeInteger(value)
        ? moneyInputText(value, field.currency)
        : '';
    case 'textArea':
      return typeof value === 'string' ? value : '';
    default:
      return typeof value === 'string' &&
        choicesOf(field.options, scope).some((choice) => choice.value === value)
        ? value
        : '';
  }
}

/** A checked kinded value: what to submit (nothing for an empty optional control) or why not. */
export type KindCheck =
  | { readonly value: JsonValue }
  | { readonly error: string }
  | { readonly skip: true };

const fails = (error: string | undefined, value: JsonValue): KindCheck =>
  error === undefined ? { value } : { error };

/**
 * Checks one kinded field's control text. Empty dates, amounts and references are skipped:
 * left out of the submission (like empty numbers and selects), or `null` in a form saving a
 * record (`checkValues`); a text area always submits its text.
 */
export function checkKindValue(field: KindFieldNode, text: string, scope: Scope): KindCheck {
  if (field.type === 'textArea') return fails(kindValueProblem(field, text), text);
  if (text.trim() === '') return { skip: true };
  switch (field.type) {
    case 'dateInput':
      return fails(kindValueProblem(field, text), text);
    case 'dateTimeInput': {
      const instant = localInputToInstant(text);
      return instant === undefined ? { error: VALUE_TEXT.dateTime } : { value: instant };
    }
    case 'moneyInput': {
      const parsed = parseMoney(text, field.currency);
      if ('problem' in parsed) return { error: parsed.problem };
      return fails(kindValueProblem(field, parsed.minor), parsed.minor);
    }
    default:
      return fails(kindValueProblem(field, text, choicesOf(field.options, scope)), text);
  }
}

/** The viewer's IANA time zone, or `UTC` when the browser does not say. */
function viewerTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** The currency's symbol and name in the viewer's locale (the code when unknown). */
function currencyWords(currency: string): { symbol: string; name: string } {
  let symbol = currency;
  let name = currency;
  try {
    const part = new Intl.NumberFormat(undefined, { style: 'currency', currency })
      .formatToParts(0)
      .find((item) => item.type === 'currency');
    if (part) symbol = part.value;
    name = new Intl.DisplayNames(undefined, { type: 'currency' }).of(currency) ?? currency;
  } catch {
    // keep the code
  }
  return { symbol, name };
}

/** One kinded field through its host component. */
export function KindField({
  field,
  common,
  value,
  setValue,
  components,
  scope,
}: {
  readonly field: KindFieldNode;
  readonly common: FieldProps;
  readonly value: string;
  readonly setValue: (value: string) => void;
  readonly components: HostComponents;
  readonly scope: Scope;
}): ReactNode {
  switch (field.type) {
    case 'dateInput': {
      const { DateInput } = components;
      return <DateInput {...common} value={value} onChange={setValue} />;
    }
    case 'dateTimeInput': {
      const { DateTimeInput } = components;
      const timeZone = viewerTimeZone();
      return (
        <DateTimeInput
          {...common}
          value={value}
          onChange={setValue}
          timeZone={timeZone}
          timeZoneHint={TEXT.timeZone(timeZone)}
          hintId={`${common.id}-hint`}
        />
      );
    }
    case 'moneyInput': {
      const { MoneyInput } = components;
      const { symbol, name } = currencyWords(field.currency);
      const digits = currencyDigits(field.currency);
      return (
        <MoneyInput
          {...common}
          value={value}
          onChange={setValue}
          currency={field.currency}
          symbol={symbol}
          currencyHint={TEXT.amountIn(name, field.currency, digits)}
          hintId={`${common.id}-hint`}
        />
      );
    }
    case 'textArea': {
      const { TextArea } = components;
      return (
        <TextArea
          {...common}
          value={value}
          onChange={setValue}
          maxLength={field.maxLength ?? DEFAULT_TEXT_AREA_LENGTH}
        />
      );
    }
    default: {
      const { ReferenceSelect } = components;
      return (
        <ReferenceSelect
          {...common}
          entity={field.entity}
          value={value}
          options={choicesOf(field.options, scope)}
          placeholder={TEXT.placeholder}
          onChange={setValue}
        />
      );
    }
  }
}
