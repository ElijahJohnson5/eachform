/**
 * Host component mapping (ADR-0007 §3). Feature trees never name DOM elements: each catalog node
 * renders through one of these semantic components, which the host can replace with its own
 * design-system components. The defaults are semantic HTML with `eachform-*` class names; their
 * optional stylesheet (`defaultStyles` from `@eachform/react/styles`) lays lists out as rows,
 * key-value pairs side by side and badges as pills, and the host's CSS can restyle any of it.
 *
 * Contract for host adapters: every string prop is untrusted plain text. Render it as a React
 * text child (never through `dangerouslySetInnerHTML`, `href`, `src` or `style`), and isolate its
 * direction (`dir="auto"` or `<bdi>`) because weak bidi marks are allowed in protocol strings.
 */

import { useEffect, useRef } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import type {
  AlertProps,
  BadgeProps,
  ButtonProps,
  CheckboxProps,
  ConfirmDialogProps,
  FieldProps,
  FormProps,
  HostComponents,
  InputProps,
  KeyValueProps,
  LinkProps,
  ListItemProps,
  ListProps,
  PanelFallbackProps,
  PanelProps,
  SelectProps,
  ColumnsProps,
  StackProps,
  SubmitStatusProps,
  TextProps,
} from './component-props.ts';
import { FieldLabel } from './field-label.tsx';
import { humanizeEnum } from './humanize.ts';
import {
  DefaultDateInput,
  DefaultDateTimeInput,
  DefaultMoneyInput,
  DefaultReferenceSelect,
  DefaultTextArea,
} from './kind-components.tsx';

export {
  DefaultDateInput,
  DefaultDateTimeInput,
  DefaultMoneyInput,
  DefaultReferenceSelect,
  DefaultTextArea,
} from './kind-components.tsx';
export type {
  DateInputProps,
  DateTimeInputProps,
  MoneyInputProps,
  ReferenceSelectProps,
  TextAreaProps,
} from './kind-props.ts';
import { DefaultBoard } from './board-default.tsx';
import { DefaultBreadcrumbs, DefaultNotice } from './page-components.tsx';
import { DefaultReveal } from './reveal.tsx';
import { DefaultSummary } from './summary.tsx';

export { DefaultReveal } from './reveal.tsx';
export type {
  AlertProps,
  BadgeProps,
  ButtonProps,
  CheckboxProps,
  ConfirmDialogProps,
  FieldProps,
  FormProps,
  HostComponents,
  InputProps,
  KeyValueItemProps,
  KeyValueProps,
  LinkProps,
  ListItemProps,
  ListProps,
  PanelFallbackProps,
  PanelProps,
  RevealProps,
  SelectOptionProps,
  SelectProps,
  ColumnsProps,
  StackProps,
  SubmitState,
  SubmitStatusProps,
  SummaryGroupProps,
  SummaryProps,
  SummaryRowProps,
  SummaryTileProps,
  TextProps,
  ValueKind,
} from './component-props.ts';
export { DefaultSummary } from './summary.tsx';
export { DefaultBoard } from './board-default.tsx';
export type {
  BoardCardProps,
  BoardColumnProps,
  BoardProps,
  BoardTargetProps,
} from './board-props.ts';

export function DefaultStack({ gap, children }: StackProps): ReactNode {
  return <div className={`eachform-stack eachform-stack--${gap}`}>{children}</div>;
}

/** A region row: cells side by side, stacked on a narrow screen (`.eachform-columns`). */
export function DefaultColumns({ cells, children }: ColumnsProps): ReactNode {
  return <div className={`eachform-columns eachform-columns--${cells}`}>{children}</div>;
}

export function DefaultText({ tone, children }: TextProps): ReactNode {
  return (
    <p className={`eachform-text eachform-text--${tone}`} dir="auto">
      {tone === 'strong' ? <strong>{children}</strong> : children}
    </p>
  );
}

/**
 * A status pill. Enum-like values read as words (`in_progress` reads "In progress"): the renderer
 * already says them so, and this keeps doing it for a host that renders the pill itself.
 */
export function DefaultBadge({ tone, children }: BadgeProps): ReactNode {
  return (
    <span className={`eachform-badge eachform-badge--${tone}`} dir="auto">
      {humanizeEnum(children)}
    </span>
  );
}

/**
 * `danger` is announced assertively (`role="alert"`); every other tone politely
 * (`role="status"`), so a panel that loads after the page does not interrupt for routine news.
 */
export function DefaultAlert({ tone, title, children }: AlertProps): ReactNode {
  return (
    <div
      className={`eachform-alert eachform-alert--${tone}`}
      role={tone === 'danger' ? 'alert' : 'status'}
    >
      {title === undefined ? null : (
        <p className="eachform-alert__title" dir="auto">
          <strong>{title}</strong>
        </p>
      )}
      <p className="eachform-alert__body" dir="auto">
        {children}
      </p>
    </div>
  );
}

export function DefaultKeyValue({ items }: KeyValueProps): ReactNode {
  return (
    <dl className="eachform-key-value">
      {items.map((item, index) => (
        // Items have no identity beyond their position in an immutable tree.
        // oxlint-disable-next-line react/no-array-index-key
        <div className="eachform-key-value__item" key={index}>
          <dt dir="auto">{item.label}</dt>
          <dd dir="auto" {...(item.kind === undefined ? {} : { 'data-kind': item.kind })}>
            {item.href === undefined || item.value === '' ? (
              item.value
            ) : (
              <a className="eachform-key-value__link" href={item.href}>
                {item.value}
              </a>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function DefaultPanelFallback({ diagnosticId }: PanelFallbackProps): ReactNode {
  return (
    <p className="eachform-panel-fallback">
      This section could not be displayed.
      {diagnosticId === undefined ? null : (
        <>
          {' '}
          Reference: <code>{diagnosticId}</code>
        </>
      )}
    </p>
  );
}

/** No wrapper element: panels render straight into the slot. */
export function DefaultPanel({ children }: PanelProps): ReactNode {
  return children;
}

/**
 * A native `<form>` with `noValidate`: the SDK runs the field checks itself and shows the errors
 * inline (native bubbles are not announced consistently and cannot be styled). Enter in a text
 * field submits through the browser's implicit submission.
 */
export function DefaultForm({ id, onSubmit, pending, statusId, children }: FormProps): ReactNode {
  return (
    <form
      id={id}
      className="eachform-form"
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
  );
}

/** `aria-invalid` and `aria-describedby` for a field with an error. */
function errorAttributes({ error, errorId }: FieldProps): {
  readonly 'aria-invalid'?: true;
  readonly 'aria-describedby'?: string;
} {
  return error === undefined ? {} : { 'aria-invalid': true, 'aria-describedby': errorId };
}

function FieldError({ error, errorId }: FieldProps): ReactNode {
  return error === undefined ? null : (
    <p id={errorId} className="eachform-field__error" dir="auto">
      {error}
    </p>
  );
}

export function DefaultCheckbox(props: CheckboxProps): ReactNode {
  const { id, name, label, disabled, required, checked, onChange } = props;
  return (
    <div className="eachform-field eachform-field--checkbox">
      <input
        id={id}
        name={name}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        required={required}
        onChange={(event) => onChange(event.currentTarget.checked)}
        {...errorAttributes(props)}
      />
      <FieldLabel id={id} label={label} required={required} />
      <FieldError {...props} />
    </div>
  );
}

export function DefaultInput(props: InputProps): ReactNode {
  const { id, name, label, disabled, required, inputType, value, onChange } = props;
  return (
    <div className={`eachform-field eachform-field--${inputType}`}>
      <FieldLabel id={id} label={label} required={required} />
      <input
        id={id}
        name={name}
        type={inputType}
        // Numbers are parsed by the SDK; `any` keeps the browser from rejecting decimals.
        {...(inputType === 'number' ? { inputMode: 'decimal' as const, step: 'any' } : {})}
        dir="auto"
        value={value}
        disabled={disabled}
        required={required}
        {...(props.maxLength === undefined ? {} : { maxLength: props.maxLength })}
        {...(props.min === undefined ? {} : { min: props.min })}
        {...(props.max === undefined ? {} : { max: props.max })}
        onChange={(event) => onChange(event.currentTarget.value)}
        {...errorAttributes(props)}
      />
      <FieldError {...props} />
    </div>
  );
}

export function DefaultSelect(props: SelectProps): ReactNode {
  const { id, name, label, disabled, required, value, options, placeholder, onChange } = props;
  return (
    <div className="eachform-field eachform-field--select">
      <FieldLabel id={id} label={label} required={required} />
      <select
        id={id}
        name={name}
        value={value}
        disabled={disabled}
        required={required}
        onChange={(event) => onChange(event.currentTarget.value)}
        {...errorAttributes(props)}
      >
        <option value="">{placeholder}</option>
        {options.map((option, index) => (
          // Options have no identity beyond their position in an immutable tree.
          // oxlint-disable-next-line react/no-array-index-key
          <option key={index} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <FieldError {...props} />
    </div>
  );
}

/** Rows (styled by the default stylesheet); an empty list says so instead of showing nothing. */
export function DefaultList({ count, children }: ListProps): ReactNode {
  if (count === 0) return <p className="eachform-list-empty">Nothing to show yet.</p>;
  return <ul className="eachform-list">{children}</ul>;
}

/** A row: what the item shows, then its actions (links to other pages) at the end. */
export function DefaultListItem({ children, actions }: ListItemProps): ReactNode {
  if (actions === undefined) return <li className="eachform-list__item">{children}</li>;
  return (
    <li className="eachform-list__item eachform-list__item--actions">
      <div className="eachform-list__content">{children}</div>
      <div className="eachform-list__actions">{actions}</div>
    </li>
  );
}

/**
 * A link to the page's URL under `EachformPageRoutes` (ADR-0039); plain text without one, since
 * the SDK cannot know where the host's pages live.
 */
export function DefaultLink({ children, href }: LinkProps): ReactNode {
  return href === undefined ? (
    <span className="eachform-link" dir="auto">
      {children}
    </span>
  ) : (
    <a className="eachform-link" href={href} dir="auto">
      {children}
    </a>
  );
}

/**
 * A placeholder while a slot loads, for `<FeatureSlot loading={<DefaultLoading />}>` (a slot
 * shows nothing while loading unless given one). Announced once, politely.
 */
export function DefaultLoading({ label = 'Loading…' }: { readonly label?: string }): ReactNode {
  return (
    <output className="eachform-loading" aria-label={label}>
      <span />
      <span />
      <span />
    </output>
  );
}

/**
 * A native button. While pending it stays focusable (`aria-disabled`, not `disabled`), so
 * keyboard focus is not lost to the page; presses are ignored by the SDK meanwhile.
 */
export function DefaultButton({
  id,
  label,
  type,
  pending,
  onClick,
  describedBy,
}: ButtonProps): ReactNode {
  return (
    <button
      id={id}
      type={type}
      className={`eachform-button eachform-button--${type}`}
      aria-disabled={pending || undefined}
      aria-describedby={describedBy}
      dir="auto"
      onClick={onClick}
    >
      {label}
    </button>
  );
}

/**
 * An inline, non-modal `alertdialog` (no `window.confirm`, which blocks the page and cannot be
 * themed): focus moves to Cancel, the safe choice; Escape cancels.
 */
export function DefaultConfirmDialog({
  id,
  message,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
}: ConfirmDialogProps): ReactNode {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancel.current?.focus();
  }, []);
  // Escape is handled on the buttons, which hold the focus while the dialog is open.
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    onCancel();
  };
  return (
    <div
      id={id}
      className="eachform-confirm"
      role="alertdialog"
      aria-modal="false"
      aria-labelledby={`${id}-message`}
    >
      <p id={`${id}-message`} dir="auto">
        {message}
      </p>
      <button
        type="button"
        className="eachform-button"
        dir="auto"
        onClick={onConfirm}
        onKeyDown={onKeyDown}
      >
        {confirmLabel}
      </button>
      <button
        ref={cancel}
        type="button"
        className="eachform-button"
        dir="auto"
        onClick={onCancel}
        onKeyDown={onKeyDown}
      >
        {cancelLabel}
      </button>
    </div>
  );
}

/**
 * Failures (`error`, `conflict`) are an `alert`, announced at once; progress and success a polite
 * `status`. The element is keyed by role so a new message is a new live region and announced.
 */
export function DefaultSubmitStatus({
  id,
  state,
  message,
  onReload,
  reloadLabel,
}: SubmitStatusProps): ReactNode {
  const urgent = state === 'error' || state === 'conflict';
  return (
    <div
      key={urgent ? 'alert' : 'status'}
      id={id}
      className={`eachform-submit-status eachform-submit-status--${state}`}
      role={urgent ? 'alert' : 'status'}
    >
      {message === '' ? null : <p dir="auto">{message}</p>}
      {state === 'conflict' && onReload !== undefined ? (
        <button type="button" className="eachform-button" dir="auto" onClick={onReload}>
          {reloadLabel}
        </button>
      ) : null}
    </div>
  );
}

export const defaultComponents: HostComponents = {
  Stack: DefaultStack,
  Columns: DefaultColumns,
  Text: DefaultText,
  Badge: DefaultBadge,
  Alert: DefaultAlert,
  KeyValue: DefaultKeyValue,
  PanelFallback: DefaultPanelFallback,
  Panel: DefaultPanel,
  Form: DefaultForm,
  Checkbox: DefaultCheckbox,
  Input: DefaultInput,
  Select: DefaultSelect,
  DateInput: DefaultDateInput,
  DateTimeInput: DefaultDateTimeInput,
  MoneyInput: DefaultMoneyInput,
  TextArea: DefaultTextArea,
  ReferenceSelect: DefaultReferenceSelect,
  List: DefaultList,
  ListItem: DefaultListItem,
  Link: DefaultLink,
  Button: DefaultButton,
  ConfirmDialog: DefaultConfirmDialog,
  SubmitStatus: DefaultSubmitStatus,
  Summary: DefaultSummary,
  Board: DefaultBoard,
  Reveal: DefaultReveal,
  Breadcrumbs: DefaultBreadcrumbs,
  Notice: DefaultNotice,
};
