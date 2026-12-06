// Props of the semantic host components and the `HostComponents` map (contract in
// `components.tsx`).

import type { ComponentType, ReactNode } from 'react';

import type { BoardProps } from './board-props.ts';
import type {
  DateInputProps,
  DateTimeInputProps,
  MoneyInputProps,
  ReferenceSelectProps,
  TextAreaProps,
} from './kind-props.ts';
import type { BreadcrumbsProps, NoticeProps } from './page-props.ts';
import type {
  AlertTone,
  BadgeTone,
  InputType,
  NumberFormat,
  StackGap,
  TextTone,
} from './protocol.ts';

/** What a formatted value is (ADR-0035), so a host can align amounts or keep line breaks. */
export type ValueKind = 'date' | 'dateTime' | 'money' | 'longText' | 'reference' | 'choice';

export interface StackProps {
  readonly gap: StackGap;
  readonly children: ReactNode;
}

/**
 * One row of a region layout (ADR-0031): `cells` cells side by side at equal width on a wide
 * screen, stacked on a narrow one. Each child is one cell (a host block or feature content).
 */
export interface ColumnsProps {
  /** 1-3. */
  readonly cells: number;
  readonly children: ReactNode;
}

export interface TextProps {
  readonly tone: TextTone;
  /** Plain text. */
  readonly children: string;
}

export interface BadgeProps {
  readonly tone: BadgeTone;
  /** Plain text: an enum-like value already in words (`in_progress` reads "In progress"). */
  readonly children: string;
  /**
   * The value as the tree gave it (`in_progress`), when it is a string: for a host that styles a
   * status by its value, as its own status badges do. Show `children`, not this.
   */
  readonly value?: string;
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
  /** Set when the value is of a field kind: formatted by the SDK in the viewer's locale. */
  readonly kind?: ValueKind;
  /**
   * For a reference: the host's own URL for the entity, from the provider's `entityHref` (never
   * from the tree). Render the value as a link to it.
   */
  readonly href?: string;
  /**
   * For a choice (`kind: 'choice'`): its stored value (`in_progress`), for a host that styles a
   * status by its value. Show `value`, which is its label.
   */
  readonly choice?: string;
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
   * Whether the field must be filled in now: its `requiredWhen` holds over the form's current
   * values (ADR-0037). Set the control's `required` (and show it). The server checks the same
   * rule, and the collection schema's required properties, and answers 422 per field.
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
  /**
   * The row's actions: when an item is a stack that ends in links (e.g. "Open"), those links,
   * already rendered through `Link`, and `children` is the rest of the item. Render them, at the
   * row's end on wide rows (the default row does). Absent for any other item.
   */
  readonly actions?: ReactNode;
}

/**
 * A link to another page of the same feature (page trees, ADR-0016). Under `EachformPageRoutes`
 * (ADR-0039) `href` is the host's own URL for it: render it. Otherwise build the URL in the
 * host's page namespace from `path` (or `slug`) and `context` (e.g.
 * `/custom/equipment/equipment-checkout?jobId=…`): all are untrusted plain values, so encode them
 * as URL components and never use one as a whole URL. Opening the target is authorized again by
 * the host like any page.
 */
export interface LinkProps {
  /** Target page slug (`^[a-z0-9]+(-[a-z0-9]+)*$`, at most 64 characters). */
  readonly slug: string;
  /** The target's path (ADR-0039): its parents' slugs, top first, then `slug`. */
  readonly path: readonly string[];
  /** The host's URL of the target, from `EachformPageRoutes` `href` (absent without one). */
  readonly href?: string;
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

// --- Summaries (ADR-0036) -------------------------------------------------------------------------
//
// Numbers arrive both raw (`value`) and as text: `display` for the eye (`1,284`, `$4,200.00`,
// `$4.2M`, `1,000+`, `—`) and `exact` for assistive technology and tooltips (`At least 1,000`,
// `$4,236,512.40`, `Not available`). Every string is plain text.

export interface SummaryTileProps {
  /** Plain text, e.g. "Open jobs". */
  readonly label: string;
  /** The measure's total; `null` when a sum is too large to be exact. */
  readonly value: number | null;
  readonly display: string;
  readonly exact: string;
  readonly format: NumberFormat;
  /** ISO 4217 code for `money` (the raw `value` is in its minor unit). */
  readonly currency?: string;
  /** Not every record was counted: the value is at least this (`display` ends in `+`). */
  readonly lowerBound: boolean;
  /** The tile's link to another page, already rendered through `Link`. */
  readonly link?: ReactNode;
}

export interface SummaryRowProps {
  /** The group's raw key (an indexed field's value), `null` when the field is missing. */
  readonly key: string | number | boolean | null;
  /** Plain text: the group's label for the key, the key as words, `Yes`/`No`, `Not set`. */
  readonly label: string;
  readonly value: number;
  readonly display: string;
  readonly exact: string;
  /** This row's part of the group's total, 0 to 1 (0 when the total is not positive). */
  readonly share: number;
  /** This row's value over the largest row's, 0 to 1: the length of its bar. */
  readonly scale: number;
}

export interface SummaryGroupProps {
  /** Plain text, e.g. "Jobs by status". */
  readonly label: string;
  /** The measure's total over every group; `null` when a sum is too large to be exact. */
  readonly total: number | null;
  readonly display: string;
  readonly exact: string;
  readonly format: NumberFormat;
  readonly currency?: string;
  readonly lowerBound: boolean;
  /** The largest groups, larger value first. Empty when no record has a value. */
  readonly rows: readonly SummaryRowProps[];
  /** The groups past the shown ones, together; `null` when every group is shown. */
  readonly others: {
    readonly groups: number;
    readonly value: number;
    readonly display: string;
    readonly exact: string;
  } | null;
}

export interface SummaryProps {
  /** The data key of the aggregate query the summary shows. */
  readonly source: string;
  readonly tiles: readonly SummaryTileProps[];
  readonly groups: readonly SummaryGroupProps[];
  /**
   * The count stopped before every record was seen: every number is a lower bound. Say so next
   * to the numbers (the default: "Too many records to count them all, so numbers marked + are
   * minimums.").
   */
  readonly truncated: boolean;
}

/** Semantic components a feature tree renders through. Override any subset on the provider. */
export interface HostComponents {
  readonly Stack: ComponentType<StackProps>;
  /** A region layout's row (ADR-0031). */
  readonly Columns: ComponentType<ColumnsProps>;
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
  /** A calendar date field (ADR-0035). */
  readonly DateInput: ComponentType<DateInputProps>;
  /** A date and time field, in the viewer's time zone (ADR-0035). */
  readonly DateTimeInput: ComponentType<DateTimeInputProps>;
  /** An amount of money in one currency (ADR-0035). */
  readonly MoneyInput: ComponentType<MoneyInputProps>;
  /** Text of several lines (ADR-0035). */
  readonly TextArea: ComponentType<TextAreaProps>;
  /** A choice among host entities, such as a job or a person (ADR-0035). */
  readonly ReferenceSelect: ComponentType<ReferenceSelectProps>;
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
  /**
   * At-a-glance numbers of a page (ADR-0036): labelled tiles and breakdowns. Render tiles as
   * labelled values (e.g. a `<dl>`), keep bars decorative (`aria-hidden`) next to their numbers,
   * and show `truncated`. The default uses the `eachform-summary` styles.
   */
  readonly Summary: ComponentType<SummaryProps>;
  /**
   * Records in columns by a choice field, moved between columns (ADR-0038). The SDK decides what
   * shows where and runs every move (`onMove`); the component offers moves only to allowed
   * targets and says why the others are not. Offer a way to move without dragging (the default
   * has a keyboard pick-up and a "Move to…" menu). The default uses the `eachform-board` styles.
   */
  readonly Board: ComponentType<BoardProps>;
  /**
   * The branch of a `when` inside a form, shown or hidden as the form is filled in (ADR-0037).
   * Render `children` only while `shown` (an exit animation may keep them a moment, `inert`),
   * and move focus out of them before they go. The default opens and closes smoothly and
   * respects `prefers-reduced-motion`.
   */
  readonly Reveal: ComponentType<RevealProps>;
  /**
   * Where a feature page sits among its feature's pages (ADR-0039), above its title
   * ({@link EachformBreadcrumbs}). The default is a plain "Equipment / Check out equipment" trail.
   */
  readonly Breadcrumbs: ComponentType<BreadcrumbsProps>;
  /** The message a page shows once after a save on another page returned to it (ADR-0039). */
  readonly Notice: ComponentType<NoticeProps>;
}

/** The props of {@link HostComponents.Reveal}. */
export interface RevealProps {
  /** Whether the branch is shown. Its fields are not submitted while it is not. */
  readonly shown: boolean;
  readonly children: ReactNode;
}
