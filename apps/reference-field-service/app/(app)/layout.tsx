import '@eachform/studio/styles.css';
import { EachformStudioDrawer } from '@eachform/studio';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { listOrganizations } from '../../src/server/auth/actor.ts';
import { requireActor } from '../../src/server/auth/current-actor.ts';
import { getDb } from '../../src/server/db/client.ts';
import { eachform, trustedContextFor } from '../../src/server/eachform.ts';
import { getTenant } from '../../src/server/jobs/queries.ts';
import { studioOptionsFor } from '../../src/server/studio-options.ts';
import { fieldOpsComponents } from '../../src/ui/eachform-components.tsx';
import { FieldOpsPageRoutes } from '../../src/ui/eachform-page-routes.tsx';
import { roleLabel } from '../../src/ui/format.ts';
import { MainNav } from '../../src/ui/main-nav.tsx';
import { ServerRefresh } from '../../src/ui/server-refresh.tsx';
import { logoutAction, switchOrganizationAction } from './actions.ts';

export default async function AppLayout({ children }: { children: ReactNode }) {
  const actor = await requireActor();
  const [tenant, organizations, menu] = await Promise.all([
    getTenant(getDb(), actor.tenantId),
    listOrganizations(getDb(), actor.userId),
    // The main menu (ADR-0041): our entries this user may see and the feature pages they may
    // open, arranged by the organization's menu profile if it has one (else our usual order).
    // Admins also get what Studio needs to preview a draft arrangement in place.
    eachform.resolveNavigation(trustedContextFor(actor), { preview: actor.role === 'admin' }),
  ]);
  return (
    // A saved feature form or a version going live refreshes the header and cached pages.
    <ServerRefresh>
      <div className="min-h-screen">
        <header className="border-b border-slate-200 bg-white">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3">
            <div className="flex items-center gap-5">
              <Link href="/jobs" className="text-lg font-semibold text-blue-800">
                FieldOps
              </Link>
              <MainNav menu={menu} />
            </div>
            <div className="flex min-w-0 items-center gap-4 text-sm">
              {organizations.length > 1 ? (
                // Keyed so the select shows the active organization again after a switch.
                <form
                  key={actor.tenantId}
                  action={switchOrganizationAction}
                  className="flex items-center gap-2"
                >
                  <label htmlFor="organization" className="sr-only">
                    Organization
                  </label>
                  <select
                    id="organization"
                    name="tenantId"
                    defaultValue={actor.tenantId}
                    className="rounded-md border border-slate-300 px-2 py-1.5"
                  >
                    {organizations.map((organization) => (
                      <option key={organization.tenantId} value={organization.tenantId}>
                        {organization.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="submit"
                    className="rounded-md border border-slate-300 px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-100"
                  >
                    Switch organization
                  </button>
                </form>
              ) : null}
              <span className="min-w-0 text-slate-600">
                <span className="font-medium text-slate-900">{tenant?.name}</span>
                {' · '}
                {actor.name} ({roleLabel(actor.role)})
              </span>
              <form action={logoutAction}>
                <button
                  type="submit"
                  className="rounded-md border border-slate-300 px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-100"
                >
                  Sign out
                </button>
              </form>
            </div>
          </div>
        </header>
        <main className="mx-auto max-w-6xl px-4 py-8">
          {/* Feature pages' URLs and our router: links, breadcrumbs, return after save. */}
          <FieldOpsPageRoutes>{children}</FieldOpsPageRoutes>
        </main>
        {/* Studio for admins, opened by a Customize button (StudioLauncher) on any page. Keyed
          to the organization and user, so a switch starts it over. */}
        {actor.role === 'admin' ? (
          <EachformStudioDrawer
            key={`${actor.tenantId}:${actor.userId}`}
            {...studioOptionsFor(actor)}
            components={fieldOpsComponents}
          />
        ) : null}
      </div>
    </ServerRefresh>
  );
}
