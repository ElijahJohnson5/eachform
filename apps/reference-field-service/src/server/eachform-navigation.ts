import type { EachformServer } from '@eachform/server';
import { navEntry } from '@eachform/server';

import type { Actor } from './auth/actor.ts';

// FieldOps' main navigation as a host menu (ADR-0041). The entries are ours, in the order the
// header shows them by default, each with the roles that already gate the page it opens: an
// organization's admin may reorder, rename, group and hide the customizable ones in Studio, and
// place their own feature pages among them. Jobs and Customize are reserved: they keep their
// place, name and visibility. A profile is presentation only: the header shows each person only
// the links we would show them anyway, and every page still checks access on its own (a hidden
// link's page opens for anyone allowed; nobody else gets in through its URL).

/** Menu name: the header's main navigation. */
export const MAIN_MENU = 'app.navigation';

export function registerMainNavigation(eachform: EachformServer<Actor>): void {
  eachform.navigation(MAIN_MENU, {
    version: '1.0.0',
    description:
      'The main navigation in the header of every signed-in page: Jobs first, then customer and team pages and the feature pages of the organization, Customize last for admins.',
    label: 'The main menu',
    entries: [
      navEntry('jobs', { label: 'Jobs', href: '/jobs', reserved: true }),
      // Every role: technicians see the customers of their own jobs.
      navEntry('customers', { label: 'Customers', href: '/customers' }),
      // What canSeeTeam admits (app/(app)/team/page.tsx checks it again).
      navEntry('team', { label: 'Team', href: '/team', roles: ['supervisor', 'admin'] }),
      navEntry('customize', {
        label: 'Customize',
        href: '/settings/customize',
        reserved: true,
        roles: ['admin'],
      }),
    ],
    pages: { surface: 'custom.page', href: (slug) => `/custom/${slug}` },
    catalog: { authorable: true },
  });
}
