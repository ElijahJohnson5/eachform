'use client';

/**
 * The default `Reveal` (ADR-0037): the branch of a `when` inside a form, shown and hidden as the
 * person fills the form in. A field that appears opens downwards from the field it depends on,
 * hanging from a thin rule that says "this belongs to the answer above"; one that disappears
 * closes the same way, inert while it does, so nothing below it jumps. Under
 * `prefers-reduced-motion` both happen at once.
 *
 * Focus never stays in content that is going away: if it is inside when the branch hides, it
 * moves to the nearest control before the branch (else after it), before the branch is inert.
 * There is no live announcement: a field that appears is the next stop in the tab order, and
 * announcing every change while someone types would drown out what they are doing.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import type { RevealProps } from './component-props.ts';

/** Longer than the default transition: unmounts even when no `transitionend` fires. */
const LEAVE_FALLBACK_MS = 400;

function motionAllowed(): boolean {
  return (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function' ||
    !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** Whether the host's styles animate the branch (the default stylesheet does). */
function animates(branch: HTMLElement): boolean {
  const view = branch.ownerDocument.defaultView;
  if (view === null) return false;
  const durations = view.getComputedStyle(branch).transitionDuration.split(',');
  return durations.some((duration) => Number.parseFloat(duration) > 0);
}

const FOCUSABLE = 'input, select, textarea, button, a[href], [tabindex]:not([tabindex="-1"])';

/** Moves focus out of `branch` to the nearest control of its form before it, else after it. */
function moveFocusOut(branch: HTMLElement): void {
  const scope = branch.closest('form') ?? branch.ownerDocument.body;
  const candidates = [...scope.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) =>
      !branch.contains(element) &&
      !element.matches(':disabled') &&
      element.closest('[inert]') === null,
  );
  const before = candidates.filter(
    (element) => (element.compareDocumentPosition(branch) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
  );
  const target = before.at(-1) ?? candidates.find((element) => !before.includes(element));
  target?.focus();
}

export function DefaultReveal({ shown, children }: RevealProps): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const [previous, setPrevious] = useState(shown);
  /** Hidden, but still closing (inert). */
  const [leaving, setLeaving] = useState(false);
  /** Shown after the form was first drawn: opens with motion (not on first paint). */
  const [entering, setEntering] = useState(false);
  if (previous !== shown) {
    setPrevious(shown);
    setLeaving(!shown);
    setEntering(shown);
  }

  // Runs before the browser paints the closing branch: focus leaves before it turns inert.
  useLayoutEffect(() => {
    if (!leaving) return;
    const branch = ref.current;
    if (branch !== null && branch.contains(branch.ownerDocument.activeElement)) {
      moveFocusOut(branch);
    }
    // Without motion (reduced, or no stylesheet animating it) the branch goes now, still
    // before paint, once focus has left it.
    if (!motionAllowed() || branch === null || !animates(branch)) setLeaving(false);
  }, [leaving]);

  useEffect(() => {
    if (!leaving) return undefined;
    const timer = setTimeout(() => setLeaving(false), LEAVE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [leaving]);

  if (!shown && !leaving) return null;
  return (
    <div
      ref={ref}
      className="eachform-reveal"
      data-state={shown ? 'open' : 'closed'}
      {...(entering && shown ? { 'data-entering': '' } : {})}
      inert={!shown}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget && !shown) setLeaving(false);
      }}
    >
      <div className="eachform-reveal__clip">
        <div className="eachform-reveal__body">{children}</div>
      </div>
    </div>
  );
}
