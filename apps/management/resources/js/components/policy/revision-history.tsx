import { ChevronRightIcon } from 'lucide-react';

import { EmptyState, RelativeTime } from '@/components/common.tsx';
import { policyDifferences } from '@/lib/policy-diff.ts';
import { presetTitle } from '@/lib/policy.ts';
import type { PolicyPageData } from '@/types/policy.ts';

/**
 * Every saved revision, newest first: who saved it, when, and what it changed from the one
 * before, in the same sentences the save step shows.
 */
export function RevisionHistory({
  revisions,
  tenantName,
}: {
  revisions: PolicyPageData['revisions'];
  tenantName: (id: string) => string;
}) {
  if (revisions.length === 0) {
    return (
      <EmptyState title="No revisions yet">
        This environment uses the built-in Review everything policy until someone saves one.
      </EmptyState>
    );
  }
  return (
    <ol className="grid">
      {revisions.map((revision, index) => {
        const previous = revisions[index + 1];
        const changes =
          previous === undefined
            ? []
            : policyDifferences(previous.policy, revision.policy, tenantName);
        return (
          <li
            key={revision.revision}
            className="grid gap-1.5 border-b border-rule/70 py-3 first:pt-0 last:border-b-0"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <p>
                <span className="font-semibold">Revision {revision.revision}</span>{' '}
                <span className="text-graphite">
                  {presetTitle(revision.preset)}
                  {index === 0 && ', in force now'}
                </span>
              </p>
              <p className="text-sm text-graphite">
                {revision.author === null
                  ? 'Set up with the environment'
                  : `Saved by ${revision.author}`}{' '}
                <RelativeTime value={revision.createdAt} />
              </p>
            </div>
            {previous === undefined ? (
              <p className="text-sm text-graphite">The environment’s first policy.</p>
            ) : changes.length === 0 ? (
              <p className="text-sm text-graphite">Saved again without changes to the rules.</p>
            ) : (
              <details className="group text-sm" open={index === 0}>
                <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-md py-0.5 pr-2 text-graphite select-none hover:text-ink focus-visible:ring-3 focus-visible:ring-seal/35 focus-visible:outline-none [&::-webkit-details-marker]:hidden">
                  <ChevronRightIcon
                    aria-hidden
                    className="size-3.5 transition-transform group-open:rotate-90 motion-reduce:transition-none"
                  />
                  {changes.length === 1
                    ? '1 change from revision '
                    : `${changes.length} changes from revision `}
                  {previous.revision}
                </summary>
                <ul className="mt-1.5 grid list-disc gap-1 pl-9 marker:text-rule-strong">
                  {changes.map((change) => (
                    <li key={change} className="text-pretty">
                      {change}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        );
      })}
    </ol>
  );
}
