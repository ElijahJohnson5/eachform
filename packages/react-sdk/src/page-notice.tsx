'use client';

/**
 * The message a page shows once after a form on another page saved and returned to it
 * (ADR-0039). The form posts it for the target page's slug before navigating; the target page
 * takes it when it shows (a client-side navigation keeps it in memory, a full load in
 * `sessionStorage`), so it is shown once, on that page only, and never travels in the URL.
 */

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import type { HostComponents } from './component-props.ts';

const STORAGE_KEY = 'eachform.page-notice';
/** A notice older than this is stale (the navigation it was for never happened). */
const MAX_AGE_MS = 60_000;
/** Between the live region appearing and its text, so the text is announced. */
const ANNOUNCE_DELAY_MS = 50;

interface PendingNotice {
  readonly slug: string;
  readonly message: string;
  readonly at: number;
}

let pending: PendingNotice | null = null;
const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.sessionStorage;
  } catch {
    return undefined;
  }
}

/** Leaves `message` for page `slug`, to show once when it next shows. */
export function postPageNotice(slug: string, message: string): void {
  pending = { slug, message, at: Date.now() };
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(pending));
  } catch {
    // Storage full or blocked: the in-memory notice still covers a client-side navigation.
  }
  for (const listener of listeners) listener();
}

function stored(): PendingNotice | null {
  try {
    const raw = storage()?.getItem(STORAGE_KEY);
    if (raw === null || raw === undefined) return null;
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const slug: unknown = Reflect.get(value, 'slug');
    const message: unknown = Reflect.get(value, 'message');
    const at: unknown = Reflect.get(value, 'at');
    return typeof slug === 'string' && typeof message === 'string' && typeof at === 'number'
      ? { slug, message: message.slice(0, 200), at }
      : null;
  } catch {
    return null;
  }
}

/** The notice left for `slug`, if any and fresh. */
function peek(slug: string): PendingNotice | null {
  const notice = pending ?? stored();
  if (notice === null || notice.slug !== slug) return null;
  return Date.now() - notice.at <= MAX_AGE_MS ? notice : null;
}

/** Takes the notice left for `slug`, if any (once). */
export function takePageNotice(slug: string): string | undefined {
  const notice = peek(slug);
  if (notice === null) return undefined;
  pending = null;
  try {
    storage()?.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to clean up.
  }
  return notice.message;
}

/**
 * The page's notice, in a polite live region. A page with a notice waiting first puts the empty
 * region on the page, then the text in it (a region added with its text already inside is not
 * reliably announced); a page without one adds no region. Takes the notice when the page shows
 * and whenever one is posted for it.
 */
export function PageNotice({
  slug,
  components,
}: {
  readonly slug: string;
  readonly components: HostComponents;
}): ReactNode {
  // Per page: a route that shows another page drops the last one's region and notice.
  const [armed, setArmed] = useState<{ slug: string; at: number } | null>(null);
  const [notice, setNotice] = useState<{ slug: string; message: string } | null>(null);
  useEffect(() => {
    const arm = (): void => {
      const waiting = peek(slug);
      if (waiting !== null) setArmed({ slug, at: waiting.at });
    };
    arm();
    listeners.add(arm);
    return () => {
      listeners.delete(arm);
    };
  }, [slug]);
  useEffect(() => {
    if (armed?.slug !== slug) return undefined;
    // A moment after the empty region is on the page, so assistive technology hears the text.
    const timer = setTimeout(() => {
      const message = takePageNotice(slug);
      if (message !== undefined) setNotice({ slug, message });
    }, ANNOUNCE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [armed, slug]);
  if (armed?.slug !== slug) return null;
  const message = notice?.slug === slug ? notice.message : undefined;
  const { Notice } = components;
  return (
    <output aria-live="polite" className="eachform-page-notice">
      {message === undefined ? null : (
        <Notice
          onDismiss={() => {
            setNotice(null);
            setArmed(null);
          }}
        >
          {message}
        </Notice>
      )}
    </output>
  );
}
