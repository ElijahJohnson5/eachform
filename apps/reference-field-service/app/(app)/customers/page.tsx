import type { Metadata } from 'next';

import { requireActor } from '../../../src/server/auth/current-actor.ts';
import { getDb } from '../../../src/server/db/client.ts';
import { customersOf } from '../../../src/server/jobs/customers.ts';
import { listJobsForActor } from '../../../src/server/jobs/queries.ts';
import { formatDay } from '../../../src/ui/format.ts';

export const metadata: Metadata = { title: 'Customers' };

// Every signed-in role: the customers of the jobs this person can see (a technician, those of
// their own jobs), from the same query as the jobs list.
export default async function CustomersPage() {
  const actor = await requireActor();
  const customers = customersOf(await listJobsForActor(getDb(), actor));
  return (
    <>
      <h1 className="text-2xl font-semibold">Customers</h1>
      {customers.length === 0 ? (
        <p className="mt-6 text-slate-600">Customers appear here once they have a job.</p>
      ) : (
        <div className="mt-6 overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-slate-600">
              <tr>
                <th scope="col" className="px-4 py-3 font-medium">
                  Customer
                </th>
                <th scope="col" className="px-4 py-3 text-right font-medium">
                  Jobs
                </th>
                <th scope="col" className="px-4 py-3 text-right font-medium">
                  Open
                </th>
                <th scope="col" className="px-4 py-3 font-medium">
                  Next visit
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {customers.map((customer) => (
                <tr key={customer.name}>
                  <th scope="row" className="px-4 py-3 text-left font-medium text-slate-900">
                    {customer.name}
                  </th>
                  <td className="px-4 py-3 text-right tabular-nums">{customer.jobs}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{customer.open}</td>
                  <td className="px-4 py-3 whitespace-nowrap">
                    {customer.next === null ? 'None scheduled' : formatDay(customer.next)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
