/**
 * Host component mapping (ADR-0007 §3). Feature trees never name DOM elements: each catalog node
 * renders through one of these semantic components, which the host can replace with its own
 * design-system components. The defaults are plain semantic HTML with `adaptive-*` class names
 * and no styles, so the host's CSS decides how they look.
 *
 * Contract for host adapters: every string prop is untrusted plain text. Render it as a React
 * text child (never through `dangerouslySetInnerHTML`, `href`, `src` or `style`), and isolate its
 * direction (`dir="auto"` or `<bdi>`) because weak bidi marks are allowed in protocol strings.
 */

import type { ComponentType, ReactNode } from 'react';

import type { AlertTone, BadgeTone, StackGap, TextTone } from './protocol.ts';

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
}

export function DefaultStack({ gap, children }: StackProps): ReactNode {
  return <div className={`adaptive-stack adaptive-stack--${gap}`}>{children}</div>;
}

export function DefaultText({ tone, children }: TextProps): ReactNode {
  return (
    <p className={`adaptive-text adaptive-text--${tone}`} dir="auto">
      {tone === 'strong' ? <strong>{children}</strong> : children}
    </p>
  );
}

export function DefaultBadge({ tone, children }: BadgeProps): ReactNode {
  return (
    <span className={`adaptive-badge adaptive-badge--${tone}`} dir="auto">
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
      className={`adaptive-alert adaptive-alert--${tone}`}
      role={tone === 'danger' ? 'alert' : 'status'}
    >
      {title === undefined ? null : (
        <p className="adaptive-alert__title" dir="auto">
          <strong>{title}</strong>
        </p>
      )}
      <p className="adaptive-alert__body" dir="auto">
        {children}
      </p>
    </div>
  );
}

export function DefaultKeyValue({ items }: KeyValueProps): ReactNode {
  return (
    <dl className="adaptive-key-value">
      {items.map((item, index) => (
        // Items have no identity beyond their position in an immutable tree.
        // oxlint-disable-next-line react/no-array-index-key
        <div className="adaptive-key-value__item" key={index}>
          <dt dir="auto">{item.label}</dt>
          <dd dir="auto">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function DefaultPanelFallback({ diagnosticId }: PanelFallbackProps): ReactNode {
  return (
    <p className="adaptive-panel-fallback">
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

export const defaultComponents: HostComponents = {
  Stack: DefaultStack,
  Text: DefaultText,
  Badge: DefaultBadge,
  Alert: DefaultAlert,
  KeyValue: DefaultKeyValue,
  PanelFallback: DefaultPanelFallback,
  Panel: DefaultPanel,
};
