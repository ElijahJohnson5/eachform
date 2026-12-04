/**
 * Host component mapping (ADR-0007 §3). Feature trees never name DOM elements: each catalog node
 * renders through one of these semantic components, which the host can replace with its own
 * design-system components. The defaults are plain semantic HTML with `eachform-*` class names
 * and no styles, so the host's CSS decides how they look.
 *
 * Contract for host adapters: every string prop is untrusted plain text. Render it as a React
 * text child (never through `dangerouslySetInnerHTML`, `href`, `src` or `style`), and isolate its
 * direction (`dir="auto"` or `<bdi>`) because weak bidi marks are allowed in protocol strings.
 */

import { useEffect, useRef } from 'react';
import type { ComponentType, KeyboardEvent, ReactNode } from 'react';

import type { AlertTone, BadgeTone, InputType, StackGap, TextTone } from './protocol.ts';

export interface StackProps {
  readonly gap: StackGap;
  readonly children: ReactNode;
}

export interface TextProps {
  readonly tone: TextTone;
  /** Plain text. */
  readonly children: string;
}

export interface BadgeProps {
  readonly tone: BadgeTone;
  /** Plain text. */
  readonly children: string;
}

export interface AlertProps {
  readonly tone: AlertTone;
  /** Plain text, absent when the tree has no title. */
  readonly title?: string;
  /** The alert body, plain text. */
  readonly children: string;
}

export interface KeyValueItemProps {
  /** Plain text. */
  readonly label: string;
  /** Plain text, already formatted. */
  readonly value: string;
}

export interface KeyValueProps {
  readonly items: readonly KeyValueItemProps[];
}

/** Props of the per-panel wrapper. */
export interface PanelProps {
  /** Feature id of the panel, when well-formed (absent for some invalid panels). */
  readonly feature?: string;
  /** Panel id, when well-formed. */
  readonly panelId?: string;
  /** The rendered panel, or its fallback. */
  readonly children: ReactNode;
}

export interface PanelFallbackProps {
  /** The panel's diagnostic id (32 hex), when the response carried a well-formed one. */
  readonly diagnosticId?: string;
}

// --- Forms, fields, lists and buttons -----------------------------------------------------------
//
// Ids: every `id` prop is a page-unique DOM id the SDK generates. Put it on the focusable
// element (the `<form>`, the native control, the `<button>`): the SDK moves focus by id (to the
// first invalid field after a failed submit, back to a button after its confirmation closes).

export interface FormProps {
  readonly id: string;
  /** Call on submit (Enter in a text field or the submit button); prevent the native submit. */
  readonly onSubmit: () => void;
  /** A submission is in flight (e.g. `aria-busy`). */
  readonly pending: boolean;
  /** Id of the form's status message ({@link SubmitStatusProps}), for `aria-describedby`. */
  readonly statusId: string;
  /** Fields, other nodes, the status message and the submit button, in that order. */
  readonly children: ReactNode;
}

/** Props every form field gets. */
export interface FieldProps {
  /** DOM id for the native control; the label's `for` points at it. */
  readonly id: string;
  /** Field name from the tree (the key in submitted values). */
  readonly name: string;
  /** Plain text. */
  readonly label: string;
  /** No input while the form submits. */
  readonly disabled: boolean;
  /**
   * Whether the browser requires a value. The protocol has no per-field `required` flag, so
   * this is `false` today; the server enforces the collection schema's required properties and
   * answers 422 per field.
   */
  readonly required: boolean;
  /** Plain-text error for this field; absent when it is valid. Set `aria-invalid` with it. */
  readonly error?: string;
  /** DOM id for the error text; reference it with `aria-describedby` while `error` is set. */
  readonly errorId: string;
}

export interface CheckboxProps extends FieldProps {
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}

export interface InputProps extends FieldProps {
  readonly inputType: InputType;
  /** The raw text of the control (numbers too: the SDK parses on submit). */
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** Text inputs: the longest accepted value in characters. */
  readonly maxLength?: number;
  /** Number inputs. */
  readonly min?: number;
  /** Number inputs. */
  readonly max?: number;
}

export interface SelectOptionProps {
  /** Plain text. */
  readonly value: string;
  /** Plain text. */
  readonly label: string;
}

export interface SelectProps extends FieldProps {
  /** The selected option's value, or `''` for none. */
  readonly value: string;
  readonly options: readonly SelectOptionProps[];
  /** Plain text for the empty choice (value `''`). */
  readonly placeholder: string;
  readonly onChange: (value: string) => void;
}

export interface ListProps {
  /** Number of items rendered (at most 100), so an adapter can show an empty state. */
  readonly count: number;
  /** One `ListItem` per item. */
  readonly children: ReactNode;
}

export interface ListItemProps {
  readonly children: ReactNode;
}

/**
 * A link to another page of the same feature (page trees, ADR-0016). The host builds the URL in
 * its own page namespace from `slug` and `context` (e.g. `/custom/<slug>?jobId=…`): both are
 * untrusted plain values, so encode them as URL components and never use them as a whole URL.
 * Opening the target is authorized again by the host like any page.
 */
export interface LinkProps {
  /** Target page slug (`^[a-z0-9]+(-[a-z0-9]+)*$`, at most 64 characters). */
  readonly slug: string;
  /** Route context of the target: the link's evaluated values that are strings, numbers or booleans. */
  readonly context: Readonly<Record<string, string | number | boolean>>;
  /** The link label, plain text. */
  readonly children: string;
}

export interface ButtonProps {
  readonly id: string;
  /** Plain text. */
  readonly label: string;
  /** `submit` for a form's submit button (no `onClick`), `button` for an action trigger. */
  readonly type: 'button' | 'submit';
  /** Its action is running: keep the button focusable (`aria-disabled`), ignore presses. */
  readonly pending: boolean;
  readonly onClick?: () => void;
  /** Id of the status message about this button's action, for `aria-describedby`. */
  readonly describedBy?: string;
}

export interface ConfirmDialogProps {
  readonly id: string;
  /** Plain text: the button's `confirm` question. */
  readonly message: string;
  /** Plain text (the button's label). */
  readonly confirmLabel: string;
  /** Plain text. */
  readonly cancelLabel: string;
  readonly onConfirm: () => void;
  /** Also for Escape. The SDK returns focus to the button afterwards. */
  readonly onCancel: () => void;
}

/** What a form or an action button is doing, and how it ended. */
export type SubmitState = 'idle' | 'pending' | 'success' | 'error' | 'conflict';

export interface SubmitStatusProps {
  readonly id: string;
  readonly state: SubmitState;
  /** Plain text; empty while idle. Announce `error` and `conflict` assertively. */
  readonly message: string;
  /** For `conflict`: reload the latest version of the record. */
  readonly onReload?: () => void;
  /** Plain text for the reload control. */
  readonly reloadLabel: string;
}

/** Semantic components a feature tree renders through. Override any subset on the provider. */
export interface HostComponents {
  readonly Stack: ComponentType<StackProps>;
  readonly Text: ComponentType<TextProps>;
  readonly Badge: ComponentType<BadgeProps>;
  readonly Alert: ComponentType<AlertProps>;
  readonly KeyValue: ComponentType<KeyValueProps>;
  /** Shown in place of a panel whose tree is invalid or failed to render. */
  readonly PanelFallback: ComponentType<PanelFallbackProps>;
  /**
   * Wraps each panel (and each fallback) of a slot, e.g. in the host's card. The default adds
   * no element.
   */
  readonly Panel: ComponentType<PanelProps>;
  readonly Form: ComponentType<FormProps>;
  readonly Checkbox: ComponentType<CheckboxProps>;
  readonly Input: ComponentType<InputProps>;
  readonly Select: ComponentType<SelectProps>;
  readonly List: ComponentType<ListProps>;
  readonly ListItem: ComponentType<ListItemProps>;
  /**
   * Links between a feature's pages. The default renders the label as plain text (no
   * navigation): the SDK does not know the host's page URLs.
   */
  readonly Link: ComponentType<LinkProps>;
  /** Form submit buttons and action triggers. */
  readonly Button: ComponentType<ButtonProps>;
  /** Asks before an action button with `confirm` runs. */
  readonly ConfirmDialog: ComponentType<ConfirmDialogProps>;
  /** Pending, success and failure messages of a form or an action button. */
  readonly SubmitStatus: ComponentType<SubmitStatusProps>;
}

export function DefaultStack({ gap, children }: StackProps): ReactNode {
  return <div className={`eachform-stack eachform-stack--${gap}`}>{children}</div>;
}

export function DefaultText({ tone, children }: TextProps): ReactNode {
  return (
    <p className={`eachform-text eachform-text--${tone}`} dir="auto">
      {tone === 'strong' ? <strong>{children}</strong> : children}
    </p>
  );
}

export function DefaultBadge({ tone, children }: BadgeProps): ReactNode {
  return (
    <span className={`eachform-badge eachform-badge--${tone}`} dir="auto">
      {children}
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
          <dd dir="auto">{item.value}</dd>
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
      <label htmlFor={id} dir="auto">
        {label}
      </label>
      <FieldError {...props} />
    </div>
  );
}

export function DefaultInput(props: InputProps): ReactNode {
  const { id, name, label, disabled, required, inputType, value, onChange } = props;
  return (
    <div className={`eachform-field eachform-field--${inputType}`}>
      <label htmlFor={id} dir="auto">
        {label}
      </label>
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
      <label htmlFor={id} dir="auto">
        {label}
      </label>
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

export function DefaultList({ children }: ListProps): ReactNode {
  return <ul className="eachform-list">{children}</ul>;
}

export function DefaultListItem({ children }: ListItemProps): ReactNode {
  return <li className="eachform-list__item">{children}</li>;
}

/** Plain text: without a host adapter the SDK cannot know where the host's pages live. */
export function DefaultLink({ children }: LinkProps): ReactNode {
  return (
    <span className="eachform-link" dir="auto">
      {children}
    </span>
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
  List: DefaultList,
  ListItem: DefaultListItem,
  Link: DefaultLink,
  Button: DefaultButton,
  ConfirmDialog: DefaultConfirmDialog,
  SubmitStatus: DefaultSubmitStatus,
};
