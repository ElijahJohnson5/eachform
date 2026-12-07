import type { ArrangedLink, ResolvedNavigationMenu } from '@eachform/react';
import { BlocksIcon, FileClockIcon, LayoutGridIcon, LinkIcon } from 'lucide-react';
import type { ComponentType } from 'react';

import { routes } from '@/lib/routes.ts';

/**
 * The organization's main menu (`console.main`) as the rail renders it, when the server shared
 * one (Console features on). The server arranged it with the organization's menu profile, if a
 * feature installed one: Applications, Audit log and the feature pages in its order, labels and
 * groups, hidden ones left out. Reserved entries (Settings, Members, Credentials) are not
 * here: the rail keeps them in its Settings section, where they always are. Hiding an entry only
 * takes it off the rail; its page checks access as it always does.
 */
export interface MenuLink {
  readonly label: string;
  readonly href: string;
  readonly icon: ComponentType<{ className?: string }>;
  readonly current: boolean;
  /** A feature page, or an entry a profile renamed: the rail says so to screen readers. */
  readonly note?: string;
}

export interface MenuSection {
  /** A group's label; top-level links have none. */
  readonly label?: string;
  readonly links: readonly MenuLink[];
}

const ICONS: Readonly<Record<string, ComponentType<{ className?: string }>>> = {
  'entry:applications': LayoutGridIcon,
  'entry:audit-log': FileClockIcon,
};

/** The Console URL of a menu href (`/`, `/audit`, `/custom/<slug>`) in organization `org`. */
export function menuHref(org: string, href: string): string {
  return href === '/' ? routes.org(org) : `${routes.org(org)}${href}`;
}

function current(path: string, href: string, org: string): boolean {
  if (href === routes.org(org)) return path === href;
  return path === href || path.startsWith(`${href}/`);
}

function link(org: string, path: string, item: ArrangedLink): MenuLink {
  const href = menuHref(org, item.href);
  const page = item.key.startsWith('page:');
  const note = page
    ? 'feature page'
    : item.ownLabel === undefined
      ? undefined
      : `${item.ownLabel}, renamed by a feature`;
  return {
    label: item.label,
    href,
    icon: page ? BlocksIcon : (ICONS[item.key] ?? LinkIcon),
    current: current(path, href, org),
    ...(note === undefined ? {} : { note }),
  };
}

/** The menu's customizable items, top-level links and groups in order, for the rail. */
export function menuSections(
  menu: ResolvedNavigationMenu,
  org: string,
  path: string,
): MenuSection[] {
  const sections: MenuSection[] = [];
  let loose: MenuLink[] = [];
  const flush = () => {
    if (loose.length > 0) sections.push({ links: loose });
    loose = [];
  };
  for (const item of menu.items) {
    if (item.kind === 'link') {
      if (!item.link.reserved) loose.push(link(org, path, item.link));
      continue;
    }
    const links = item.links.filter((entry) => !entry.reserved);
    if (links.length === 0) continue;
    flush();
    sections.push({ label: item.label, links: links.map((entry) => link(org, path, entry)) });
  }
  flush();
  return sections;
}
