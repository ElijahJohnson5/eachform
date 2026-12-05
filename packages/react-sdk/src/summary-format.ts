// Numbers of a `summary` (ADR-0036) as text: grouped digits, money from minor units, large values
// shortened, lower bounds marked. Pure, so a host adapter gets the same strings as the default.

import { humanizeEnum } from './humanize.ts';
import type { NumberFormat } from './protocol.ts';

/** How a measure's number is shown. */
export interface MeasureFormat {
  readonly format: NumberFormat;
  /** ISO 4217 code, for `money`: the value is an integer amount of its minor unit (cents). */
  readonly currency?: string;
}

/** A measure's number as text. */
export interface FormattedMeasure {
  /** Short text for the eye: `1,284`, `$4,200.00`, `$42,000`, `$4.2M`, `1,000+`, `—`. */
  readonly display: string;
  /** Full text for assistive technology and tooltips: `At least 1,000`, `$4,236,512.40`. */
  readonly exact: string;
}

/** Shown for a number that is not available (a sum too large to be exact). */
export const NOT_AVAILABLE = 'Not available';

/** From this size on, values are shortened (`4.2M`). */
const COMPACT_FROM = 1_000_000;
/** From this many major units on, money drops its minor digits (`$42,000`). */
const WHOLE_MONEY_FROM = 10_000;

/** Digits of `currency`'s minor unit (2 for USD, 0 for JPY), or `null` for an unusable code. */
export function currencyDigits(currency: string): number | null {
  try {
    const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits;
    return typeof digits === 'number' ? digits : null;
  } catch {
    return null;
  }
}

function numberText(value: number, options: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(undefined, options).format(value);
}

/** The exact and the short text of a plain number. */
function plain(value: number): FormattedMeasure {
  const exact = numberText(value, { maximumFractionDigits: 2 });
  if (Math.abs(value) < COMPACT_FROM) return { display: exact, exact };
  const display = numberText(value, {
    notation: 'compact',
    maximumFractionDigits: 1,
    roundingMode: 'trunc',
  });
  return { display, exact };
}

/** The exact and the short text of an amount in `currency`'s minor unit. */
function money(minor: number, currency: string, digits: number): FormattedMeasure {
  const amount = minor / 10 ** digits;
  const base: Intl.NumberFormatOptions = { style: 'currency', currency };
  const exact = numberText(amount, {
    ...base,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  const size = Math.abs(amount);
  if (size < WHOLE_MONEY_FROM) return { display: exact, exact };
  const display =
    size < COMPACT_FROM
      ? numberText(amount, { ...base, maximumFractionDigits: 0, roundingMode: 'trunc' })
      : numberText(amount, {
          ...base,
          notation: 'compact',
          maximumFractionDigits: 1,
          roundingMode: 'trunc',
        });
  return { display, exact };
}

/**
 * A measure's value as text. `null` (a sum that is not exact) reads `—`. A lower bound (the scan
 * stopped early) gets a `+` and reads "At least …". Money with an unusable currency code falls
 * back to a plain number of minor units, never a guessed amount.
 */
export function formatMeasure(
  value: number | null,
  format: MeasureFormat,
  lowerBound: boolean,
): FormattedMeasure {
  if (value === null || !Number.isFinite(value)) return { display: '—', exact: NOT_AVAILABLE };
  const digits =
    format.format === 'money' && format.currency !== undefined
      ? currencyDigits(format.currency)
      : null;
  const text =
    digits !== null && format.currency !== undefined
      ? money(value, format.currency, digits)
      : plain(value);
  if (!lowerBound) return text;
  return { display: `${text.display}+`, exact: `At least ${text.exact}` };
}

/** Shown for a group whose field is missing on its records. */
export const NOT_SET = 'Not set';

/**
 * The label of a group key: the group's own label for it (`options`), else the key as words
 * (`in_progress` reads "In progress"), `Yes`/`No` for booleans, `Not set` for a missing value.
 */
export function groupKeyLabel(
  key: string | number | boolean | null,
  options: Readonly<Record<string, string | undefined>> | undefined,
): string {
  if (key === null) return NOT_SET;
  const own =
    options !== undefined && Object.hasOwn(options, String(key)) ? options[String(key)] : undefined;
  if (own !== undefined) return own;
  if (typeof key === 'boolean') return key ? 'Yes' : 'No';
  if (typeof key === 'number') return plain(key).exact;
  return key === '' ? NOT_SET : humanizeEnum(key);
}
