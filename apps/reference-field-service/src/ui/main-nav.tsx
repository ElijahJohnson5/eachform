'use client';

// FieldOps' main navigation (ADR-0041): Jobs, then our customer and team pages and the feature
// pages this person may open, as their organization arranged them (links, and named groups that
// open like More), then Customize for admins. What `resolveNavigation` gave the layout already
// holds only the links we show this person; while Studio previews a draft arrangement in this
// tab, `useNavigationMenu` lays the same links out with it.
//
// A few items sit beside Jobs; the rest are under More (on a narrow screen, everything is under
// Menu). For admins, More and Menu end with "Arrange this menu", which opens Studio on it. Every menu opens with the keyboard, closes on Escape (focus back on its button), on a
// click elsewhere and when a page opens.

import { useNavigationMenu } from '@eachform/react';
import type { ResolvedNavigationMenu } from '@eachform/react';
import { StudioLauncher } from '@eachform/studio';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { isCurrent, linksOf, menuLayout, navGroups } from './nav-groups.ts';
import type { NavItem, NavLink } from './nav-groups.ts';

const LINK =
  'rounded-md px-1 py-1 text-sm font-medium text-slate-700 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 aria-[current=page]:text-blue-800';
const MENU_LINK = 'block px-3 py-2 hover:bg-slate-100';

function NavAnchor({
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

const Chevron = ({ open }: { readonly open: boolean }) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 16 16"
    className={`size-3.5 transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
  >
    <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.75" />
  </svg>
);

/** A button that opens a list under it: More, Menu, or one of the organization's groups. */
function Disclosure({
  label,
  current,
  className = '',
  panelClassName,
  children,
}: {
  /** What the button says (text, or text per screen width). */
  readonly label: ReactNode;
  /** Classes that mark the button current (a page of its list is open), per screen width. */
  readonly current: string;
  readonly className?: string;
  readonly panelClassName: string;
  readonly children: (close: () => void) => ReactNode;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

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
    <div ref={root} className={`relative ${className}`}>
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
        className={`${LINK} inline-flex items-center gap-1 ${current}`}
      >
        {label}
        <Chevron open={open} />
      </button>
      <ul
        id={id}
        hidden={!open}
        className={`z-40 mt-2 rounded-lg border border-slate-200 bg-white p-1 shadow-lg ${panelClassName}`}
      >
        {children(() => setOpen(false))}
      </ul>
    </div>
  );
}

/** Items as rows of an open list: a link, or a group's name above its links. */
function MenuRows({
  items,
  close,
  rowClassName = '',
}: {
  readonly items: readonly NavItem[];
  readonly close: () => void;
  readonly rowClassName?: string;
}): ReactNode {
  return items.map((item) =>
    item.kind === 'link' ? (
      <li key={`link:${item.link.href}`} className={rowClassName}>
        <NavAnchor link={item.link} className={MENU_LINK} onOpen={close} />
      </li>
    ) : (
      <li key={`group:${item.label}`} className={`${rowClassName} py-1`}>
        <GroupRows label={item.label} links={item.links} close={close} />
      </li>
    ),
  );
}

function GroupRows({
  label,
  links,
  close,
}: {
  readonly label: string;
  readonly links: readonly NavLink[];
  readonly close: () => void;
}): ReactNode {
  const id = useId();
  return (
    <>
      <span id={id} className="block px-3 pt-1 pb-0.5 text-xs font-medium text-slate-500">
        {label}
      </span>
      <ul aria-labelledby={id}>
        {links.map((link) => (
          <li key={link.href}>
            <NavAnchor link={link} className={`${MENU_LINK} pl-5`} onOpen={close} />
          </li>
        ))}
      </ul>
    </>
  );
}

/** A group beside Jobs on a wide screen: its name opens its links. */
function GroupMenu({
  label,
  links,
}: {
  readonly label: string;
  readonly links: readonly NavLink[];
}) {
  const pathname = usePathname();
  return (
    <Disclosure
      label={label}
      current={links.some((link) => isCurrent(link.href, pathname)) ? 'text-blue-800' : ''}
      className="max-lg:hidden"
      panelClassName="absolute left-0 w-64"
    >
      {(close) =>
        links.map((link) => (
          <li key={link.href}>
            <NavAnchor link={link} className={MENU_LINK} onOpen={close} />
          </li>
        ))
      }
    </Disclosure>
  );
}

export function MainNav({ menu }: { readonly menu: ResolvedNavigationMenu }): ReactNode {
  const { items: arranged, draft } = useNavigationMenu(menu);
  const pathname = usePathname();
  const { leading, items, trailing } = menuLayout(arranged);
  const { inline, more } = navGroups(items);
  const hereIn = (list: readonly NavItem[]) =>
    linksOf(list).some((link) => isCurrent(link.href, pathname));
  // Only admins get a preview basis (they are the ones who can arrange it in Studio).
  const arrangeable = menu.preview !== undefined;
  return (
    <nav
      aria-label="Main"
      // Studio's draft arrangement, shown only in the admin's own tab while they edit it.
      className={`flex items-center gap-x-3 ${draft === null ? '' : 'rounded-lg px-2 py-1 outline-2 outline-offset-2 outline-amber-400 outline-dashed'}`}
    >
      {leading.map((link) => (
        <NavAnchor key={link.href} link={link} />
      ))}
      {inline.map((item) =>
        item.kind === 'link' ? (
          <NavAnchor key={`link:${item.link.href}`} link={item.link} className="max-lg:hidden" />
        ) : (
          <GroupMenu key={`group:${item.label}`} label={item.label} links={item.links} />
        ),
      )}
      {items.length > 0 || arrangeable ? (
        <Disclosure
          // On a wide screen, More holds only what doesn't fit; without any, it isn't there.
          className={more.length === 0 && !arrangeable ? 'lg:hidden' : ''}
          label={
            <>
              <span className="lg:hidden">Menu</span>
              <span className="max-lg:hidden">More</span>
            </>
          }
          current={`${hereIn(items) ? 'max-lg:text-blue-800' : ''} ${hereIn(more) ? 'lg:text-blue-800' : ''}`}
          // Narrow screens: the full width under the header, never wider than the viewport.
          panelClassName="max-lg:fixed max-lg:inset-x-4 lg:absolute lg:right-0 lg:w-64"
        >
          {(close) => (
            <>
              {/* Beside Jobs on a wide screen; here on a narrow one. */}
              <MenuRows items={inline} close={close} rowClassName="lg:hidden" />
              <MenuRows items={more} close={close} />
              {arrangeable ? (
                <li className="mt-1 border-t border-slate-200 pt-1">
                  <StudioLauncher
                    menu={menu.menu}
                    className={`${MENU_LINK} w-full rounded-md text-left text-sm font-medium text-slate-700 focus-visible:outline-2 focus-visible:outline-blue-600`}
                  >
                    Arrange this menu
                  </StudioLauncher>
                </li>
              ) : null}
            </>
          )}
        </Disclosure>
      ) : null}
      {trailing.map((link) => (
        <NavAnchor key={link.href} link={link} />
      ))}
      {draft === null ? null : (
        // On a phone Studio covers the page, and the chip would push the header off the screen.
        <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium whitespace-nowrap text-amber-900 max-sm:sr-only">
          Draft menu
        </span>
      )}
    </nav>
  );
}
