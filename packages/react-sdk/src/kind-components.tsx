/**
 * Default components of the field kinds (ADR-0035): native controls, so keyboard entry, screen
 * readers and mobile pickers work as the browser makes them. Same contract as `components.tsx`:
 * every string prop is untrusted plain text, rendered as text.
 */

import type { ReactNode } from 'react';

import type { FieldProps } from './component-props.ts';
import type {
  DateInputProps,
  DateTimeInputProps,
  MoneyInputProps,
  ReferenceSelectProps,
  TextAreaProps,
} from './kind-props.ts';

/** `aria-invalid` and `aria-describedby` (error first, then any hint). */
function described(
  { error, errorId }: FieldProps,
  hintId?: string,
): { readonly 'aria-invalid'?: true; readonly 'aria-describedby'?: string } {
  const ids = [error === undefined ? undefined : errorId, hintId].filter(Boolean).join(' ');
  return {
    ...(error === undefined ? {} : { 'aria-invalid': true as const }),
    ...(ids === '' ? {} : { 'aria-describedby': ids }),
  };
}

function Label({ id, label }: { readonly id: string; readonly label: string }): ReactNode {
  return (
    <label htmlFor={id} dir="auto">
      {label}
    </label>
  );
}

function KindError({ error, errorId }: FieldProps): ReactNode {
  return error === undefined ? null : (
    <p id={errorId} className="eachform-field__error" dir="auto">
      {error}
    </p>
  );
}

/** `<input type="date">`: typed with the keyboard segment by segment, or picked. */
export function DefaultDateInput(props: DateInputProps): ReactNode {
  const { id, name, label, disabled, required, value, onChange } = props;
  return (
    <div className="eachform-field eachform-field--date">
      <Label id={id} label={label} />
      <input
        id={id}
        name={name}
        type="date"
        value={value}
        disabled={disabled}
        required={required}
        onChange={(event) => onChange(event.currentTarget.value)}
        {...described(props)}
      />
      <KindError {...props} />
    </div>
  );
}

/** `<input type="datetime-local">` with the time zone the value is read in. */
export function DefaultDateTimeInput(props: DateTimeInputProps): ReactNode {
  const { id, name, label, disabled, required, value, onChange, timeZoneHint, hintId } = props;
  return (
    <div className="eachform-field eachform-field--date-time">
      <Label id={id} label={label} />
      <input
        id={id}
        name={name}
        type="datetime-local"
        value={value}
        disabled={disabled}
        required={required}
        onChange={(event) => onChange(event.currentTarget.value)}
        {...described(props, hintId)}
      />
      <p id={hintId} className="eachform-field__hint" dir="auto">
        {timeZoneHint}
      </p>
      <KindError {...props} />
    </div>
  );
}

/**
 * A text control for an amount, with the currency's symbol in front and its code after (both
 * decorative: the hint names the currency for screen readers). `inputMode="decimal"` brings up
 * a numeric keypad; the SDK parses the text, so grouping and the locale's separator are fine.
 */
export function DefaultMoneyInput(props: MoneyInputProps): ReactNode {
  const { id, name, label, disabled, required, value, onChange } = props;
  const { currency, symbol, currencyHint, hintId } = props;
  return (
    <div className="eachform-field eachform-field--money">
      <Label id={id} label={label} />
      <div className="eachform-money">
        {symbol === currency ? null : (
          <span className="eachform-money__symbol" aria-hidden="true">
            {symbol}
          </span>
        )}
        <input
          id={id}
          name={name}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          dir="ltr"
          value={value}
          disabled={disabled}
          required={required}
          onChange={(event) => onChange(event.currentTarget.value)}
          {...described(props, hintId)}
        />
        <span className="eachform-money__code" aria-hidden="true">
          {currency}
        </span>
      </div>
      <p id={hintId} className="eachform-visually-hidden">
        {currencyHint}
      </p>
      <KindError {...props} />
    </div>
  );
}

/** A `<textarea>`, with a count once most of the room is used. */
export function DefaultTextArea(props: TextAreaProps): ReactNode {
  const { id, name, label, disabled, required, value, onChange, maxLength } = props;
  let used = 0;
  for (const _ of value) used += 1;
  const counterId = `${id}-count`;
  const showCount = used >= maxLength * 0.8;
  return (
    <div className="eachform-field eachform-field--text-area">
      <Label id={id} label={label} />
      <textarea
        id={id}
        name={name}
        dir="auto"
        rows={4}
        value={value}
        maxLength={maxLength}
        disabled={disabled}
        required={required}
        onChange={(event) => onChange(event.currentTarget.value)}
        {...described(props, showCount ? counterId : undefined)}
      />
      {showCount ? (
        <p id={counterId} className="eachform-field__hint eachform-field__count">
          {`${used.toLocaleString()} of ${maxLength.toLocaleString()} characters`}
        </p>
      ) : null}
      <KindError {...props} />
    </div>
  );
}

/** A native select over the entities the host resource returned. */
export function DefaultReferenceSelect(props: ReferenceSelectProps): ReactNode {
  const { id, name, label, disabled, required, value, options, placeholder, onChange } = props;
  return (
    <div className={`eachform-field eachform-field--reference`}>
      <Label id={id} label={label} />
      <select
        id={id}
        name={name}
        value={value}
        disabled={disabled}
        required={required}
        onChange={(event) => onChange(event.currentTarget.value)}
        {...described(props)}
      >
        <option value="">{placeholder}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <KindError {...props} />
    </div>
  );
}
