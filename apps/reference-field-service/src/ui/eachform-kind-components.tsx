'use client';

// FieldOps styles for the field kinds of feature pages (ADR-0035): dates, amounts, long text and
// references render as the app's own controls. Native controls underneath, so keyboard entry,
// screen readers and mobile pickers work as the browser makes them.
import type {
  DateInputProps,
  DateTimeInputProps,
  FieldProps,
  HostComponents,
  MoneyInputProps,
  ReferenceSelectProps,
  TextAreaProps,
} from '@eachform/react';

const CONTROL =
  'mt-1 block w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm shadow-sm focus:border-blue-600 focus:ring-2 focus:ring-blue-600/30 focus:outline-none aria-invalid:border-red-600 disabled:bg-slate-50';

/** `aria-invalid` and `aria-describedby` (the error first, then any hint). */
function described({ error, errorId }: FieldProps, hintId?: string) {
  const ids = [error === undefined ? undefined : errorId, hintId].filter(Boolean).join(' ');
  return {
    ...(error === undefined ? {} : { 'aria-invalid': true }),
    ...(ids === '' ? {} : { 'aria-describedby': ids }),
  };
}

/**
 * A field's label, with a quiet "Required" while the field must be filled in (a conditional
 * rule, ADR-0037); hidden from screen readers, which hear the control's own `required`.
 */
export const Label = ({
  id,
  label,
  required,
}: {
  id: string;
  label: string;
  required: boolean;
}) => (
  <label htmlFor={id} className="block text-sm font-medium text-slate-700" dir="auto">
    {label}
    {required ? (
      <span aria-hidden="true" className="ml-2 text-xs font-normal text-slate-500">
        Required
      </span>
    ) : null}
  </label>
);

const FieldError = ({ error, errorId }: FieldProps) =>
  error === undefined ? null : (
    <p id={errorId} className="mt-1 text-sm text-red-700" dir="auto">
      {error}
    </p>
  );

const Hint = ({ id, children }: { id: string; children: string }) => (
  <p id={id} className="mt-1 text-xs text-slate-500" dir="auto">
    {children}
  </p>
);

export const fieldOpsKindComponents: Partial<HostComponents> = {
  DateInput: (props: DateInputProps) => (
    <div>
      <Label id={props.id} label={props.label} required={props.required} />
      <input
        id={props.id}
        name={props.name}
        type="date"
        className={`${CONTROL} max-w-48 tabular-nums`}
        value={props.value}
        disabled={props.disabled}
        required={props.required}
        onChange={(event) => props.onChange(event.currentTarget.value)}
        {...described(props)}
      />
      <FieldError {...props} />
    </div>
  ),
  DateTimeInput: (props: DateTimeInputProps) => (
    <div>
      <Label id={props.id} label={props.label} required={props.required} />
      <input
        id={props.id}
        name={props.name}
        type="datetime-local"
        className={`${CONTROL} max-w-64 tabular-nums`}
        value={props.value}
        disabled={props.disabled}
        required={props.required}
        onChange={(event) => props.onChange(event.currentTarget.value)}
        {...described(props, props.hintId)}
      />
      <Hint id={props.hintId}>{props.timeZoneHint}</Hint>
      <FieldError {...props} />
    </div>
  ),
  // The symbol in front and the code after are decorative: the hint names the currency.
  MoneyInput: (props: MoneyInputProps) => (
    <div>
      <Label id={props.id} label={props.label} required={props.required} />
      <div className="mt-1 flex max-w-64 items-stretch rounded-md border border-slate-300 shadow-sm focus-within:border-blue-600 focus-within:ring-2 focus-within:ring-blue-600/30 has-aria-invalid:border-red-600">
        {props.symbol === props.currency ? null : (
          <span aria-hidden="true" className="flex items-center pl-3 text-sm text-slate-500">
            {props.symbol}
          </span>
        )}
        <input
          id={props.id}
          name={props.name}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          dir="ltr"
          className="min-w-0 flex-1 rounded-md border-0 px-2 py-1.5 text-right text-sm tabular-nums focus:ring-0 focus:outline-none"
          value={props.value}
          disabled={props.disabled}
          required={props.required}
          onChange={(event) => props.onChange(event.currentTarget.value)}
          {...described(props, props.hintId)}
        />
        <span
          aria-hidden="true"
          className="flex items-center rounded-r-md border-l border-slate-200 bg-slate-50 px-2 text-xs font-medium text-slate-600"
        >
          {props.currency}
        </span>
      </div>
      <p id={props.hintId} className="sr-only">
        {props.currencyHint}
      </p>
      <FieldError {...props} />
    </div>
  ),
  TextArea: (props: TextAreaProps) => {
    // Code points, as the server counts maxLength.
    let used = 0;
    for (const _ of props.value) used += 1;
    const counterId = `${props.id}-count`;
    const showCount = used >= props.maxLength * 0.8;
    return (
      <div>
        <Label id={props.id} label={props.label} required={props.required} />
        <textarea
          id={props.id}
          name={props.name}
          rows={4}
          dir="auto"
          className={`${CONTROL} resize-y`}
          value={props.value}
          maxLength={props.maxLength}
          disabled={props.disabled}
          required={props.required}
          onChange={(event) => props.onChange(event.currentTarget.value)}
          {...described(props, showCount ? counterId : undefined)}
        />
        {showCount ? (
          <Hint id={counterId}>
            {`${used.toLocaleString()} of ${props.maxLength.toLocaleString()} characters`}
          </Hint>
        ) : null}
        <FieldError {...props} />
      </div>
    );
  },
  ReferenceSelect: (props: ReferenceSelectProps) => (
    <div>
      <Label id={props.id} label={props.label} required={props.required} />
      <select
        id={props.id}
        name={props.name}
        className={`${CONTROL} max-w-80`}
        value={props.value}
        disabled={props.disabled}
        required={props.required}
        onChange={(event) => props.onChange(event.currentTarget.value)}
        {...described(props)}
      >
        <option value="">{props.placeholder}</option>
        {props.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <FieldError {...props} />
    </div>
  ),
};

/**
 * The app's own page for an entity a feature's reference field names: a job opens its job page.
 * People have no page of their own here, so they show as plain names.
 */
export function fieldOpsEntityHref(entity: string, id: string): string | undefined {
  return entity === 'job' ? `/jobs/${encodeURIComponent(id)}` : undefined;
}
