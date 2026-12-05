import '@eachform/react/styles.css';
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
import { roleLabel } from '../../src/ui/format.ts';
import { logoutAction, switchOrganizationAction } from './actions.ts';

export default async function AppLayout({ children }: { children: ReactNode }) {
  const actor = await requireActor();
  const [tenant, organizations, featurePages] = await Promise.all([
    getTenant(getDb(), actor.tenantId),
    listOrganizations(getDb(), actor.userId),
    // Feature pages this user may open (installed for the organization, allowed by our rule).
    eachform.listNavigation(trustedContextFor(actor)),
  ]);
  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-4 py-3">
          <div className="flex items-center gap-6">
            <Link href="/jobs" className="text-lg font-semibold text-blue-800">
              FieldOps
            </Link>
            <nav aria-label="Main">
              <Link
                href="/jobs"
                className="text-sm font-medium text-slate-700 hover:text-slate-900"
              >
                Jobs
              </Link>
              {featurePages.map((page) => (
                <Link
                  key={`${page.surface} ${page.slug}`}
                  href={`/custom/${page.slug}`}
                  className="ml-4 text-sm font-medium text-slate-700 hover:text-slate-900"
                >
                  {page.label}
                </Link>
              ))}
              {actor.role === 'admin' ? (
                <Link
                  href="/settings/customize"
                  className="ml-4 text-sm font-medium text-slate-700 hover:text-slate-900"
                >
                  Customize
                </Link>
              ) : null}
            </nav>
          </div>
          <div className="flex items-center gap-4 text-sm">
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
            <span className="text-slate-600">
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
      <main className="mx-auto max-w-6xl px-4 py-8">{children}</main>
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
  );
}
