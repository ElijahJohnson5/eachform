// Display of values whose key-value row carries a `format` (ADR-0035): dates without a time-zone
// shift, instants in the viewer's time zone, money from integer minor units, long text as it
// is, choices by their labels, and references by the name the host resource gives them, linked
// where the host says.

import {
  formatCalendarDate,
  formatInstant,
  formatMoney,
  referenceChoices,
} from '@eachform/protocol/values';

import type { ValueKind } from './component-props.ts';
import { evaluate } from './expressions.ts';
import type { Scope } from './expressions.ts';
import type { JsonValue, ValueFormat } from './protocol.ts';

/**
 * The host's URL for an entity a feature references, or `undefined` for none. Hosts build it
 * from their own routes; `id` is untrusted plain text, so encode it as a URL component.
 */
export type EntityHref = (entity: string, id: string) => string | undefined;

/** A formatted value for a key-value row. */
export interface FormattedValue {
  readonly value: string;
  readonly kind: ValueKind;
  readonly href?: string;
}

/** Formats `value` as `format` says; values of another type show as nothing. */
export function formatKind(
  value: JsonValue,
  format: ValueFormat,
  scope: Scope,
  entityHref?: EntityHref,
): FormattedValue {
  switch (format.kind) {
    case 'date':
      return { kind: 'date', value: formatCalendarDate(value) };
    case 'dateTime':
      return { kind: 'dateTime', value: formatInstant(value) };
    case 'longText':
      return { kind: 'longText', value: typeof value === 'string' ? value : '' };
    case 'choice':
      // A value the labels do not name (one added since) reads as it is stored.
      return {
        kind: 'choice',
        value:
          typeof value === 'string'
            ? Object.hasOwn(format.labels, value)
              ? (format.labels[value] ?? value)
              : value
            : '',
      };
    case 'money':
      return {
        kind: 'money',
        value:
          typeof value === 'number' && Number.isSafeInteger(value)
            ? formatMoney(value, format.currency)
            : '',
      };
    default: {
      if (typeof value !== 'string' || value === '') return { kind: 'reference', value: '' };
      const { items, value: valueKey, label } = format.options;
      const named = referenceChoices(evaluate(items, scope), valueKey, label).find(
        (choice) => choice.value === value,
      );
      let href: unknown;
      try {
        href = entityHref?.(format.entity, value);
      } catch {
        href = undefined;
      }
      return {
        kind: 'reference',
        // An entity the viewer's list does not name (gone, or not theirs to see): its id.
        value: named?.label ?? value,
        ...(typeof href === 'string' && href !== '' ? { href } : {}),
      };
    }
  }
}
