/**
 * Values of the field kinds (ADR-0035), shared by the host server SDK (record validation, submit
 * checks, query order) and the React renderer (inputs, client checks, display), so both sides
 * apply exactly the same rules. Pure and dependency-free (no Ajv, no hashing): safe in a browser
 * bundle under a strict CSP. Exported as `@eachform/protocol/values`.
 *
 * Time semantics:
 * - `date` is a calendar day, `YYYY-MM-DD` (years 0001-9999, real days only), with no time zone:
 *   the same day for everyone, shown without any time-zone shift.
 * - `dateTime` is an instant, stored as UTC `YYYY-MM-DDTHH:MM:SS.sssZ` exactly (what
 *   `Date.prototype.toISOString` writes, so text order is time order); people enter and read it
 *   in their own time zone.
 * - `money` is an integer number of minor units of the field's ISO 4217 currency (cents for
 *   USD, yen for JPY), never a float; it is parsed from and formatted to text with integer
 *   arithmetic only.
 */

/** The ADR-0035 form field node types and what a check needs of each. */
export type KindFieldSpec =
  | { readonly type: 'dateInput' }
  | { readonly type: 'dateTimeInput' }
  | {
      readonly type: 'moneyInput';
      readonly currency: string;
      readonly min?: number;
      readonly max?: number;
    }
  | { readonly type: 'textArea'; readonly maxLength?: number }
  | { readonly type: 'referenceSelect' };

/** One option of a reference field: an entity id and its name. */
export interface ReferenceChoice {
  readonly value: string;
  readonly label: string;
}

/** Most characters a text area accepts when its node says nothing. */
export const DEFAULT_TEXT_AREA_LENGTH = 2000;

/** Most options a reference field offers (the elements a list renders at most). */
export const MAX_REFERENCE_CHOICES = 100;

/** Messages of the shared checks (plain English; renderers may localize). */
export const VALUE_TEXT = {
  date: 'Enter a date.',
  dateTime: 'Enter a date and time.',
  amount: 'Enter an amount.',
  text: 'Enter text.',
  decimals: (digits: number): string =>
    digits === 0 ? 'Enter a whole amount.' : `Use at most ${String(digits)} decimal places.`,
  atLeast: (text: string): string => `Enter ${text} or more.`,
  atMost: (text: string): string => `Enter ${text} or less.`,
  tooLong: (max: number): string => `Use at most ${String(max)} characters.`,
  choose: 'Choose one of the options.',
} as const;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const INSTANT = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{3}Z$/u;

function daysIn(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** Whether `value` is a calendar date `YYYY-MM-DD` (years 0001-9999). */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = DATE.exec(value);
  if (match === null) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= daysIn(year, month);
}

/** Whether `value` is a UTC instant `YYYY-MM-DDTHH:MM:SS.sssZ` (no leap seconds). */
export function isUtcInstant(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = INSTANT.exec(value);
  if (match === null || !isCalendarDate(match[1])) return false;
  return Number(match[2]) <= 23 && Number(match[3]) <= 59 && Number(match[4]) <= 59;
}

/** Digits after the decimal separator of `currency` (2 for USD, 0 for JPY; 2 if unknown). */
export function currencyDigits(currency: string): number {
  try {
    const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits;
    return typeof digits === 'number' && digits >= 0 && digits <= 4 ? digits : 2;
  } catch {
    return 2;
  }
}

/** `minor` as an exact decimal string in major units (`125050`, 2 digits → `1250.50`). */
export function minorToDecimal(minor: number, digits: number): string {
  const sign = minor < 0 ? '-' : '';
  const units = String(Math.abs(minor));
  if (digits === 0) return `${sign}${units}`;
  const padded = units.padStart(digits + 1, '0');
  return `${sign}${padded.slice(0, -digits)}.${padded.slice(-digits)}`;
}

function isDecimal(text: string): text is `${number}` {
  return /^-?\d+(?:\.\d+)?$/u.test(text);
}

/** An integer amount of minor units as money text in `locale` (exact, no float rounding). */
export function formatMoney(minor: number, currency: string, locale?: string): string {
  const digits = currencyDigits(currency);
  const decimal = minorToDecimal(minor, digits);
  try {
    const format = new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    // Intl.NumberFormat v3 formats a decimal string exactly (no binary rounding).
    return isDecimal(decimal) ? format.format(decimal) : `${decimal} ${currency}`;
  } catch {
    return `${decimal} ${currency}`;
  }
}

/** The group and decimal separators of `locale`. */
function separators(locale?: string): { group: string; decimal: string } {
  let group = ',';
  let decimal = '.';
  try {
    for (const part of new Intl.NumberFormat(locale).formatToParts(12_345.6)) {
      if (part.type === 'group') group = part.value;
      if (part.type === 'decimal') decimal = part.value;
    }
  } catch {
    // keep the defaults
  }
  return { group, decimal };
}

/**
 * Money text as people type it (`1,250.50`, `1250.5`, `$1,250`, `-3`) in `locale`, to integer
 * minor units of `currency`. Grouping separators, spaces and currency symbols are ignored; more
 * decimals than the currency has is an error, never rounded.
 */
export function parseMoney(
  text: string,
  currency: string,
  locale?: string,
): { readonly minor: number } | { readonly problem: string } {
  const digits = currencyDigits(currency);
  const { group, decimal } = separators(locale);
  let cleaned = text.trim();
  const negative = /^[-−(]/u.test(cleaned) || /^[^\d]*-/u.test(cleaned);
  cleaned = cleaned.replaceAll(group, '').replaceAll(/[\s  ']/gu, '');
  if (decimal !== '.') cleaned = cleaned.replaceAll('.', '').replaceAll(decimal, '.');
  cleaned = cleaned.replaceAll(/[^\d.]/gu, '');
  const match = /^(\d+)(?:\.(\d*))?$|^\.(\d+)$/u.exec(cleaned);
  if (match === null) return { problem: VALUE_TEXT.amount };
  const whole = match[1] ?? '0';
  const fraction = match[2] ?? match[3] ?? '';
  if (fraction.length > digits) return { problem: VALUE_TEXT.decimals(digits) };
  const minorText = `${whole}${fraction.padEnd(digits, '0')}`.replace(/^0+(?=\d)/u, '');
  const minor = Number(minorText) * (negative ? -1 : 1);
  if (!Number.isSafeInteger(minor)) return { problem: VALUE_TEXT.amount };
  return { minor: Object.is(minor, -0) ? 0 : minor };
}

/** Text for an amount input showing `minor` (no currency symbol, no grouping). */
export function moneyInputText(minor: number, currency: string, locale?: string): string {
  const decimal = minorToDecimal(minor, currencyDigits(currency));
  const separator = separators(locale).decimal;
  return separator === '.' ? decimal : decimal.replace('.', separator);
}

/**
 * The options of a reference field: the elements of `items` (an array from a resource) whose
 * `valueKey` member is a non-empty string, labelled by their `labelKey` member (the id when it
 * is not a non-empty string), first occurrence of each id, at most {@link MAX_REFERENCE_CHOICES}.
 */
export function referenceChoices(
  items: unknown,
  valueKey: string,
  labelKey: string,
): ReferenceChoice[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: ReferenceChoice[] = [];
  for (const item of items.slice(0, MAX_REFERENCE_CHOICES)) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const value: unknown = Object.hasOwn(item, valueKey) ? Reflect.get(item, valueKey) : undefined;
    const label: unknown = Object.hasOwn(item, labelKey) ? Reflect.get(item, labelKey) : undefined;
    if (typeof value !== 'string' || value === '' || seen.has(value)) continue;
    seen.add(value);
    out.push({ value, label: typeof label === 'string' && label !== '' ? label : value });
  }
  return out;
}

function codePoints(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/**
 * Why `value` (as submitted: a string, an integer or nothing) does not fit an ADR-0035 field;
 * `undefined` when it does. `choices` are a reference field's options as resolved where the
 * check runs (the server resolves them itself). The renderer and the host SDK both call this.
 */
export function kindValueProblem(
  field: KindFieldSpec,
  value: unknown,
  choices: readonly ReferenceChoice[] = [],
  locale?: string,
): string | undefined {
  switch (field.type) {
    case 'dateInput':
      return isCalendarDate(value) ? undefined : VALUE_TEXT.date;
    case 'dateTimeInput':
      return isUtcInstant(value) ? undefined : VALUE_TEXT.dateTime;
    case 'moneyInput': {
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) return VALUE_TEXT.amount;
      if (field.min !== undefined && value < field.min) {
        return VALUE_TEXT.atLeast(formatMoney(field.min, field.currency, locale));
      }
      if (field.max !== undefined && value > field.max) {
        return VALUE_TEXT.atMost(formatMoney(field.max, field.currency, locale));
      }
      return undefined;
    }
    case 'textArea': {
      if (typeof value !== 'string') return VALUE_TEXT.text;
      const max = field.maxLength ?? DEFAULT_TEXT_AREA_LENGTH;
      return codePoints(value) > max ? VALUE_TEXT.tooLong(max) : undefined;
    }
    default:
      return typeof value === 'string' && choices.some((choice) => choice.value === value)
        ? undefined
        : VALUE_TEXT.choose;
  }
}

/**
 * Why a stored value does not fit its record field's `kind` (the checks JSON Schema cannot
 * express without a regular expression): a `date` that is not a calendar date, a `dateTime` that
 * is not a UTC instant. `undefined` for any other field or a fitting value.
 */
export function storedKindProblem(schema: unknown, value: unknown): string | undefined {
  if (typeof schema !== 'object' || schema === null) return undefined;
  const kind: unknown = Reflect.get(schema, 'kind');
  if (kind === 'date' && !isCalendarDate(value)) return 'is not a calendar date (YYYY-MM-DD)';
  if (kind === 'dateTime' && !isUtcInstant(value)) {
    return 'is not a UTC instant (YYYY-MM-DDTHH:MM:SS.sssZ)';
  }
  return undefined;
}

/**
 * Orders two values of one record field for a list (`orderBy`): values of the field's type
 * first, in their natural order (text by code point, so dates and instants by time; numbers;
 * `false` before `true`; a choice by the position of its value in `choices`), anything else
 * (missing, another type) after them. Returns <0, 0 or >0 for ascending order.
 */
export function compareFieldValues(a: unknown, b: unknown, choices?: readonly string[]): number {
  const rank = (value: unknown): number | string | undefined => {
    if (choices !== undefined) {
      const index = typeof value === 'string' ? choices.indexOf(value) : -1;
      return index === -1 ? undefined : index;
    }
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'string') return value;
    return undefined;
  };
  const x = rank(a);
  const y = rank(b);
  if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? 1 : -1;
  if (typeof x !== typeof y) return typeof x === 'number' ? -1 : 1;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** A calendar date as people read it in `locale` (no time-zone shift), or `''` if not one. */
export function formatCalendarDate(value: unknown, locale?: string): string {
  if (!isCalendarDate(value)) return '';
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year ?? 1, (month ?? 1) - 1, day ?? 1));
  // Years before 100 would be read as 19xx by Date.UTC.
  date.setUTCFullYear(year ?? 1);
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
  } catch {
    return value;
  }
}

/** A UTC instant as people read it in `locale` and `timeZone` (default: theirs), or `''`. */
export function formatInstant(value: unknown, locale?: string, timeZone?: string): string {
  if (!isUtcInstant(value)) return '';
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
      ...(timeZone === undefined ? {} : { timeZone }),
    }).format(new Date(value));
  } catch {
    return value;
  }
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/** A UTC instant as the value of a `datetime-local` control in the viewer's time zone. */
export function instantToLocalInput(value: unknown): string {
  if (!isUtcInstant(value)) return '';
  const date = new Date(value);
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * The value of a `datetime-local` control (`YYYY-MM-DDTHH:MM[:SS]`, the viewer's wall time) as a
 * UTC instant, or `undefined` when it is not one.
 */
export function localInputToInstant(value: string): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(value);
  if (match === null || !isCalendarDate(`${match[1]}-${match[2]}-${match[3]}`)) return undefined;
  const [y, mo, d, h, mi, s] = match.slice(1).map((part) => Number(part ?? '0'));
  if ((h ?? 0) > 23 || (mi ?? 0) > 59 || (s ?? 0) > 59) return undefined;
  const date = new Date(y ?? 0, (mo ?? 1) - 1, d ?? 1, h ?? 0, mi ?? 0, s ?? 0);
  date.setFullYear(y ?? 0, (mo ?? 1) - 1, d ?? 1);
  if (Number.isNaN(date.getTime())) return undefined;
  const iso = date.toISOString();
  return isUtcInstant(iso) ? iso : undefined;
}
