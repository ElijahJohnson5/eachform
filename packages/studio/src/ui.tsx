'use client';

// Small building blocks shared by Studio's screens: icons, the status pill, the technical-details
// disclosure, the busy indicator and a modal dialog that keeps focus inside it.

import { useEffect, useId, useRef } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import { useStudioConfig } from './config.tsx';
import type { StudioStatus } from './status.ts';

export type IconName =
  | 'close'
  | 'back'
  | 'send'
  | 'clock'
  | 'check'
  | 'alert'
  | 'plus'
  | 'spark'
  | 'pencil'
  | 'grip'
  | 'eye'
  | 'eyeOff'
  | 'undo'
  | 'stop'
  | 'people'
  | 'branch'
  | 'equals'
  | 'lock';

const PATHS: Readonly<Record<IconName, string>> = {
  close: 'M6 6l12 12M18 6L6 18',
  back: 'M15 5l-7 7 7 7',
  send: 'M12 19V6M6 11l6-6 6 6',
  clock: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  alert:
    'M12 8v5M12 16.5v.5M10.3 4.2L2.8 17.5A2 2 0 0 0 4.5 20.5h15a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z',
  plus: 'M12 5v14M5 12h14',
  pencil: 'M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4',
  grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
  eyeOff:
    'M3 3l18 18M10.6 6A9.7 9.7 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-2.7 3.4M6.6 6.9C4 8.6 2.5 12 2.5 12S6 18.5 12 18.5c1.6 0 3-.4 4.3-1.1M9.9 10a2.5 2.5 0 0 0 3.5 3.6',
  undo: 'M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  stop: 'M7 7h10v10H7z',
  // A rule: a field hanging from the answer above it.
  branch: 'M6 4v6a4 4 0 0 0 4 4h8M15 11l3 3-3 3',
  // A computed value.
  equals: 'M5 9h14M5 15h14',
  // Kept in place by the app.
  lock: 'M8 11V8a4 4 0 0 1 8 0v3M6 11h12v9H6z',
  people:
    'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20a6.5 6.5 0 0 1 13 0M16 4.3a3.5 3.5 0 0 1 0 6.4M18.5 14.2A6.5 6.5 0 0 1 21.5 20',
  spark:
    'M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.8 2.8M14.9 14.9l2.8 2.8M6.3 17.7l2.8-2.8M14.9 9.1l2.8-2.8',
};

/** A decorative stroke icon; the control next to it carries the accessible name. */
export function Icon({ name }: { readonly name: IconName }): ReactNode {
  return (
    <svg
      className="ef-icon"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

/** The status pill: the Console's word, colored by tone. */
export function StatusPill({
  status,
  state,
}: {
  readonly status: StudioStatus;
  /** The control plane's state behind it, for tests and support. */
  readonly state?: string | undefined;
}): ReactNode {
  return (
    <span
      className={`ef-pill ef-pill--${status.tone}`}
      data-testid="studio-status"
      data-status={status.kind}
      {...(state === undefined ? {} : { 'data-state': state })}
    >
      <span className="ef-pill__dot" aria-hidden="true" />
      {status.label}
    </span>
  );
}

/** A working indicator: three dots that rest under reduced motion. */
export function Busy({ label }: { readonly label: string }): ReactNode {
  return (
    <span className="ef-busy" role="status">
      <span className="ef-busy__dots" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      {label}
    </span>
  );
}

export interface TechnicalRow {
  readonly label: string;
  readonly value: string | number | null | undefined;
}

/**
 * Digests, generations, bindings and lineage, for provider staff: rendered only when the host
 * passes `showTechnicalDetails`, and folded away even then.
 */
/** Past this length a status's reason is folded away under "Why": the sentence says enough. */
const LONG_DETAIL = 200;

/** Why a status is what it is (the control plane's or the policy's words). */
export function StatusDetail({ detail }: { readonly detail: string | null }): ReactNode {
  if (detail === null) return null;
  if (detail.length <= LONG_DETAIL) return <p className="ef-statusline__detail">{detail}</p>;
  return (
    <details className="ef-statusline__why">
      <summary>Why</summary>
      <p className="ef-statusline__detail">{detail}</p>
    </details>
  );
}

export function TechnicalDetails({ rows }: { readonly rows: readonly TechnicalRow[] }): ReactNode {
  const { showTechnicalDetails } = useStudioConfig();
  const shown = rows.filter((row) => row.value !== null && row.value !== undefined);
  if (!showTechnicalDetails || shown.length === 0) return null;
  return (
    <details className="ef-technical" data-testid="technical-details">
      <summary>Technical details</summary>
      <dl>
        {shown.map((row) => (
          <div key={row.label}>
            <dt>{row.label}</dt>
            <dd>
              <code>{String(row.value)}</code>
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), summary';

/** The elements Tab can reach inside `root`, in order. */
export function focusableIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) => !element.closest('[hidden], [inert]'),
  );
}

/** Keeps Tab and Shift+Tab inside `root`. Returns whether it moved focus. */
export function trapTab(event: KeyboardEvent<HTMLElement>, root: HTMLElement): boolean {
  if (event.key !== 'Tab') return false;
  const items = focusableIn(root);
  const first = items[0];
  const last = items.at(-1);
  if (!first || !last) {
    event.preventDefault();
    return true;
  }
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !root.contains(active))) {
    event.preventDefault();
    last.focus();
    return true;
  }
  if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
    return true;
  }
  return false;
}

/**
 * A modal dialog inside Studio: focus moves in when it opens and back when it closes, Tab stays
 * inside, Escape closes it (and only it, not the drawer around it).
 */
export function Dialog({
  title,
  onClose,
  children,
  footer,
  testId,
}: {
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  readonly testId?: string;
}): ReactNode {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel.current?.focus();
    return () => previous?.focus();
  }, []);
  return (
    <div className="ef-dialog" role="presentation">
      <div className="ef-dialog__scrim" aria-hidden="true" onClick={onClose} />
      <div
        ref={panel}
        className="ef-dialog__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid={testId}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
          }
          if (panel.current) trapTab(event, panel.current);
        }}
      >
        <div className="ef-dialog__head">
          <h3 id={titleId} className="ef-dialog__title">
            {title}
          </h3>
          <button type="button" className="ef-icon-button" aria-label="Close" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
        <div className="ef-dialog__body">{children}</div>
        {footer ? <div className="ef-dialog__foot">{footer}</div> : null}
      </div>
    </div>
  );
}
