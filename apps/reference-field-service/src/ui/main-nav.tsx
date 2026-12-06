'use client';

// FieldOps' main navigation: Jobs, the feature pages this person may open and, for admins,
// Customize. A few feature pages sit beside Jobs; with many (or on a narrow screen) the rest are
// under More, a disclosure that opens with the keyboard, closes on Escape (focus back on More),
// on a click elsewhere and when a page opens.

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { isCurrent, navGroups } from './nav-groups.ts';
import type { NavLink } from './nav-groups.ts';

const LINK =
  'rounded-md px-1 py-1 text-sm font-medium text-slate-700 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 aria-[current=page]:text-blue-800';

function NavItem({
  link,
  className = '',
  onOpen,
}: {
  readonly link: NavLink;
  readonly className?: string;
  /** Called when the page opens from here (the menu closes). */
  readonly onOpen?: () => void;
}) {
  const pathname = usePathname();
  return (
    <Link
      href={link.href}
      aria-current={isCurrent(link.href, pathname) ? 'page' : undefined}
      className={`${LINK} ${className}`}
      {...(onOpen ? { onClick: onOpen } : {})}
    >
      {link.label}
    </Link>
  );
}

function More({
  inline,
  more,
}: {
  readonly inline: readonly NavLink[];
  readonly more: readonly NavLink[];
}): ReactNode {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const pathname = usePathname();
  const here = [...inline, ...more].some((link) => isCurrent(link.href, pathname));

  const close = () => setOpen(false);
  // While open: Escape closes it (focus back on the button); a click or focus elsewhere too.
  useEffect(() => {
    if (!open) return undefined;
    const outside = (target: EventTarget | null) =>
      !(target instanceof Node && root.current?.contains(target));
    const away = (event: Event) => {
      if (outside(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('focusin', away);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('focusin', away);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  return (
    <div
      ref={root}
      // On a wide screen (lg), More holds only the pages that don't fit; without any, it isn't there.
      className={`relative ${more.length === 0 ? 'lg:hidden' : ''}`}
    >
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
        className={`${LINK} inline-flex items-center gap-1 ${here ? 'max-lg:text-blue-800' : ''}`}
      >
        <span className="lg:hidden">Features</span>
        <span className="max-lg:hidden">More</span>
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          className={`size-3.5 transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
        >
          <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.75" />
        </svg>
      </button>
      {/* Narrow screens: the full width under the header, never wider than the viewport. */}
      <ul
        id={id}
        hidden={!open}
        className="z-40 mt-2 rounded-lg border border-slate-200 bg-white p-1 shadow-lg max-lg:fixed max-lg:inset-x-4 lg:absolute lg:right-0 lg:w-64"
      >
        {inline.map((link) => (
          // Beside Jobs on a wide screen; here on a narrow one.
          <li key={link.href} className="lg:hidden">
            <NavItem link={link} className="block px-3 py-2 hover:bg-slate-100" onOpen={close} />
          </li>
        ))}
        {more.map((link) => (
          <li key={link.href}>
            <NavItem link={link} className="block px-3 py-2 hover:bg-slate-100" onOpen={close} />
          </li>
        ))}
      </ul>
    </div>
  );
}

export function MainNav({
  features,
  admin,
}: {
  readonly features: readonly NavLink[];
  readonly admin: boolean;
}): ReactNode {
  const { inline, more } = navGroups(features);
  return (
    <nav aria-label="Main" className="flex items-center gap-x-3">
      <NavItem link={{ href: '/jobs', label: 'Jobs' }} />
      {inline.map((link) => (
        <NavItem key={link.href} link={link} className="max-lg:hidden" />
      ))}
      {features.length > 0 ? <More inline={inline} more={more} /> : null}
      {admin ? <NavItem link={{ href: '/settings/customize', label: 'Customize' }} /> : null}
    </nav>
  );
}
