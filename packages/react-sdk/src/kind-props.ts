// Props of the field kind components (ADR-0035): date, date and time, money, long text and
// reference fields. Each is a host-mappable component of its own (`HostComponents`), so a host
// can route them to its design system's date picker, currency field or person picker.

import type { FieldProps, SelectProps } from './component-props.ts';

/** A calendar date, with no time zone. */
export interface DateInputProps extends FieldProps {
  /** `YYYY-MM-DD`, or `''` for none (what `<input type="date">` uses). */
  readonly value: string;
  readonly onChange: (value: string) => void;
}

/** An instant, entered in the viewer's own time zone and stored in UTC by the SDK. */
export interface DateTimeInputProps extends FieldProps {
  /**
   * Wall time in the viewer's time zone, `YYYY-MM-DDTHH:MM` (what
   * `<input type="datetime-local">` uses), or `''` for none. The SDK converts it to UTC.
   */
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** The viewer's IANA time zone (e.g. `Europe/Berlin`), for a hint next to the control. */
  readonly timeZone: string;
  /** Plain text naming the time zone, e.g. "Your time zone: Europe/Berlin". */
  readonly timeZoneHint: string;
  /** DOM id for the hint; reference it with `aria-describedby`. */
  readonly hintId: string;
}

/** An amount of money in one currency. */
export interface MoneyInputProps extends FieldProps {
  /**
   * The text of the control in the viewer's locale (`1250.50`, `1250,50`), or `''`. The SDK
   * parses it into integer minor units on submit and refuses more decimals than the currency
   * has; it is never turned into a float.
   */
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** ISO 4217 code, e.g. `USD`. */
  readonly currency: string;
  /** The currency's symbol in the viewer's locale (`$`, `€`, `CA$`), for a prefix. */
  readonly symbol: string;
  /** Plain text naming the currency, e.g. "Amount in US dollars". */
  readonly currencyHint: string;
  /** DOM id for the hint; reference it with `aria-describedby`. */
  readonly hintId: string;
}

/** Text of several lines. */
export interface TextAreaProps extends FieldProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** The longest accepted value in characters. */
  readonly maxLength: number;
}

/**
 * A choice among host entities (a job, a person), offered from the host resource the feature
 * reads: the options are already the entities this viewer may see. Select props plus `entity`.
 */
export interface ReferenceSelectProps extends SelectProps {
  /** The entity kind from the host catalog, e.g. `user` or `job`. */
  readonly entity: string;
}
