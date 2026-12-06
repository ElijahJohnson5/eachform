'use client';

// FieldOps styles for feature panels: the Eachform UI tree renders through these instead of the
// SDK's unstyled defaults, so features look like the rest of the app. A client module, so the
// job page (a server component) can hand them to <EachformSlot>.
import type {
  AlertProps,
  BadgeProps,
  ButtonProps,
  CheckboxProps,
  FieldProps,
  FormProps,
  HostComponents,
  InputProps,
  KeyValueProps,
  LinkProps,
  ListItemProps,
  ListProps,
  PanelProps,
  SelectProps,
  StackProps,
  SubmitStatusProps,
  TextProps,
} from '@eachform/react';
import { DefaultReveal } from '@eachform/react';
import NextLink from 'next/link';

import { customPageHref } from './custom-page-href.ts';
import { FieldOpsBoard } from './eachform-board.tsx';
import { Label, fieldOpsKindComponents } from './eachform-kind-components.tsx';
import { fieldOpsPageComponents } from './eachform-page-components.tsx';
import { FieldOpsSummary } from './eachform-summary.tsx';
import { PILL, statusColors } from './status-badge.tsx';

/** The badge colours of a choice's stored value, when it is a job status. */
const statusOf = (choice: string | undefined): string | undefined =>
  choice === undefined ? undefined : statusColors(choice);

const GAP = { sm: 'space-y-2', md: 'space-y-3', lg: 'space-y-4' } as const;
const TEXT = { default: 'text-slate-900', muted: 'text-slate-600', strong: 'font-semibold' };
const BADGE = {
  neutral: 'bg-slate-100 text-slate-700 ring-slate-300',
  success: 'bg-emerald-50 text-emerald-800 ring-emerald-300',
  warning: 'bg-amber-50 text-amber-800 ring-amber-300',
  danger: 'bg-red-50 text-red-800 ring-red-300',
} as const;
const ALERT = {
  info: 'border-blue-200 bg-blue-50 text-blue-900',
  success: 'border-emerald-200 bg-emerald-50 text-emerald-900',
  warning: 'border-amber-200 bg-amber-50 text-amber-900',
  danger: 'border-red-200 bg-red-50 text-red-900',
} as const;

const BUTTON =
  'rounded-md border border-slate-300 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-100 aria-disabled:opacity-60';
const STATUS = {
  idle: '',
  pending: 'text-slate-600',
  success: 'text-emerald-800',
  error: 'text-red-700',
  conflict: 'text-red-700',
} as const;

/** `aria-invalid` and `aria-describedby` while a field has an error (the SDK moves focus to it). */
const invalid = ({ error, errorId }: FieldProps) =>
  error === undefined ? {} : { 'aria-invalid': true, 'aria-describedby': errorId };

const FieldError = ({ error, errorId }: FieldProps) =>
  error === undefined ? null : (
    <p id={errorId} className="mt-1 text-sm text-red-700" dir="auto">
      {error}
    </p>
  );

export const fieldOpsComponents: Partial<HostComponents> = {
  ...fieldOpsKindComponents,
  ...fieldOpsPageComponents,
  // Each feature panel is a card, like the page's own sidebar cards.
  Panel: ({ children }: PanelProps) => (
    <div className="rounded-lg border border-slate-200 bg-white p-5">{children}</div>
  ),
  Stack: ({ gap, children }: StackProps) => <div className={GAP[gap]}>{children}</div>,
  Text: ({ tone, children }: TextProps) => (
    <p className={`text-sm ${TEXT[tone]}`} dir="auto">
      {children}
    </p>
  ),
  // A job's status looks like the job page's own badge; any other value takes the tone.
  Badge: ({ tone, children, value }: BadgeProps) => (
    <span
      className={`mr-2 ${PILL} ${(tone === 'neutral' && value !== undefined ? statusColors(value) : undefined) ?? BADGE[tone]}`}
      dir="auto"
    >
      {children}
    </span>
  ),
  Alert: ({ tone, title, children }: AlertProps) => (
    <div
      className={`rounded-md border p-3 text-sm ${ALERT[tone]}`}
      role={tone === 'danger' ? 'alert' : 'status'}
    >
      {title !== undefined && (
        <p className="font-semibold" dir="auto">
          {title}
        </p>
      )}
      <p dir="auto">{children}</p>
    </div>
  ),
  // Label and value side by side; inside a list row, compact columns (label over value).
  KeyValue: ({ items }: KeyValueProps) => (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm [li_&]:grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] [li_&]:gap-y-2">
      {items.map((item) => (
        <div key={item.label} className="contents [li_&]:flex [li_&]:flex-col">
          <dt className="text-slate-500 [li_&]:text-xs" dir="auto">
            {item.label}
          </dt>
          {/* Amounts and dates line up in figures; long text keeps its line breaks. */}
          <dd
            className={`font-medium ${item.kind === 'money' || item.kind === 'date' || item.kind === 'dateTime' ? 'tabular-nums' : ''} ${item.kind === 'longText' ? 'whitespace-pre-line [li_&]:line-clamp-3' : ''}`}
            dir="auto"
          >
            {item.value === '' ? (
              // No value: the dash the summaries show for one, and words for screen readers.
              <>
                <span aria-hidden="true" className="font-normal text-slate-400">
                  —
                </span>
                <span className="sr-only">Not set</span>
              </>
            ) : item.kind === 'choice' && statusOf(item.choice) !== undefined ? (
              // A job's status, shown by a feature: the job page's badge, in its words.
              <span className={`${PILL} ${statusOf(item.choice) ?? ''}`}>{item.value}</span>
            ) : item.href === undefined ? (
              item.value
            ) : (
              <NextLink
                href={item.href}
                className="text-blue-700 underline-offset-2 hover:underline"
              >
                {item.value}
              </NextLink>
            )}
          </dd>
        </div>
      ))}
    </dl>
  ),
  // Lists are rows in one bordered block; a row's links (its actions) sit at its end. From `sm`
  // the rows share one grid (subgrid), so every row's fields keep the same columns whether or
  // not its links are shown (a completed job offers no checkout); on a phone the links go under
  // the fields.
  List: ({ count, children }: ListProps) =>
    count === 0 ? (
      <p className="rounded-md border border-dashed border-slate-300 px-4 py-5 text-center text-sm text-slate-500">
        Nothing to show yet.
      </p>
    ) : (
      <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 sm:grid sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-x-6">
        {children}
      </ul>
    ),
  ListItem: ({ children, actions }: ListItemProps) => (
    <li className="flex flex-col gap-2 px-4 py-3 sm:col-span-full sm:grid sm:grid-cols-subgrid sm:items-center">
      <div className="min-w-0">{children}</div>
      <div className="flex flex-wrap items-center gap-3 empty:hidden sm:justify-end sm:empty:block">
        {actions}
      </div>
    </li>
  ),
  // Forms: native controls with <label for>, errors referenced by aria-describedby.
  Form: ({ id, onSubmit, pending, statusId, children }: FormProps) => (
    <form
      id={id}
      className="space-y-3 not-first:border-t not-first:border-slate-100 not-first:pt-3"
      noValidate
      aria-busy={pending || undefined}
      aria-describedby={statusId}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      {children}
    </form>
  ),
  Checkbox: (props: CheckboxProps) => (
    <div>
      <div className="flex items-center gap-2">
        <input
          id={props.id}
          name={props.name}
          type="checkbox"
          className="size-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600/30"
          checked={props.checked}
          disabled={props.disabled}
          required={props.required}
          onChange={(event) => props.onChange(event.currentTarget.checked)}
          {...invalid(props)}
        />
        <label htmlFor={props.id} className="text-sm text-slate-700" dir="auto">
          {props.label}
          {props.required ? (
            <span aria-hidden="true" className="ml-2 text-xs text-slate-500">
              Required
            </span>
          ) : null}
        </label>
      </div>
      <FieldError {...props} />
    </div>
  ),
  Input: (props: InputProps) => (
    <div>
      <Label id={props.id} label={props.label} required={props.required} />
      <input
        id={props.id}
        name={props.name}
        type={props.inputType}
        className="mt-1 block w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm shadow-sm focus:border-blue-600 focus:ring-2 focus:ring-blue-600/30 focus:outline-none aria-invalid:border-red-600"
        dir="auto"
        value={props.value}
        disabled={props.disabled}
        required={props.required}
        {...(props.maxLength === undefined ? {} : { maxLength: props.maxLength })}
        {...(props.min === undefined ? {} : { min: props.min })}
        {...(props.max === undefined ? {} : { max: props.max })}
        onChange={(event) => props.onChange(event.currentTarget.value)}
        {...invalid(props)}
      />
      <FieldError {...props} />
    </div>
  ),
  // A choice (a priority, a status): the same field look as an input, never the bare default.
  Select: (props: SelectProps) => (
    <div>
      <Label id={props.id} label={props.label} required={props.required} />
      <select
        id={props.id}
        name={props.name}
        className="mt-1 block w-full max-w-80 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm shadow-sm focus:border-blue-600 focus:ring-2 focus:ring-blue-600/30 focus:outline-none aria-invalid:border-red-600"
        value={props.value}
        disabled={props.disabled}
        required={props.required}
        onChange={(event) => props.onChange(event.currentTarget.value)}
        {...invalid(props)}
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
  // Links between a feature's pages: our own /custom/<path> URLs (FieldOpsPageRoutes, ADR-0039),
  // the context as query parameters. The target page is authorized again when it opens.
  Link: ({ slug, path, href, context, children }: LinkProps) => {
    return (
      <NextLink
        href={href ?? customPageHref(path.length > 0 ? path : [slug], context)}
        className="text-sm font-medium text-blue-700 underline-offset-2 hover:underline"
        dir="auto"
      >
        {children}
      </NextLink>
    );
  },
  Button: ({ id, label, type, pending, onClick, describedBy }: ButtonProps) => (
    <button
      id={id}
      type={type}
      className={BUTTON}
      aria-disabled={pending || undefined}
      aria-describedby={describedBy}
      dir="auto"
      onClick={onClick}
    >
      {label}
    </button>
  ),
  SubmitStatus: ({ id, state, message, onReload, reloadLabel }: SubmitStatusProps) => {
    const urgent = state === 'error' || state === 'conflict';
    return (
      <div
        key={urgent ? 'alert' : 'status'}
        id={id}
        role={urgent ? 'alert' : 'status'}
        className={`text-sm ${STATUS[state]}`}
      >
        {message !== '' && <p dir="auto">{message}</p>}
        {state === 'conflict' && onReload !== undefined && (
          <button type="button" className={`${BUTTON} mt-2`} onClick={onReload}>
            {reloadLabel}
          </button>
        )}
      </div>
    );
  },
  // Page summaries: a strip of numbers and ranked bars (`eachform-summary.tsx`).
  Summary: FieldOpsSummary,
  Board: FieldOpsBoard,
  // Conditional fields (ADR-0037): the SDK's reveal, styled in app/globals.css.
  Reveal: DefaultReveal,
};
