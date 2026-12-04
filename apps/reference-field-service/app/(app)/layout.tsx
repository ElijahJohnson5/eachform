import Link from 'next/link';
import type { ReactNode } from 'react';

import { requireActor } from '../../src/server/auth/current-actor.ts';
import { getDb } from '../../src/server/db/client.ts';
import { getTenant } from '../../src/server/jobs/queries.ts';
import { roleLabel } from '../../src/ui/format.ts';
import { logoutAction } from './actions.ts';

export default async function AppLayout({ children }: { children: ReactNode }) {
  const actor = await requireActor();
  const tenant = await getTenant(getDb(), actor.tenantId);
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
              {actor.role === 'admin' ? (
                <Link
                  href="/studio"
                  className="ml-4 text-sm font-medium text-slate-700 hover:text-slate-900"
                >
                  Eachform Studio
                </Link>
              ) : null}
            </nav>
          </div>
          <div className="flex items-center gap-4 text-sm">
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
    </div>
  );
}
