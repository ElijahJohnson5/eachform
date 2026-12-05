import { Link } from '@inertiajs/react';

import { StateDot } from '@/components/common.tsx';
import { OutcomePill } from '@/components/policy/outcome.tsx';
import {
  FLOOR_NAMES,
  decidedPhrase,
  decider,
  factsUnavailableSentence,
  reasonSentence,
} from '@/lib/decisions.ts';
import { OUTCOMES, permitBecause, presetTitle, ruleName } from '@/lib/policy.ts';
import { routes } from '@/lib/routes.ts';
import { capitalize } from '@/lib/vocabulary.ts';
import type { FactLine, PolicyReading } from '@/types/policy.ts';

/** "Revision 3 (Recommended)", linked to the policy page; the built-in policy has no revision. */
export function PolicyRevisionLink({
  reading,
  org,
  app,
  environment,
}: {
  reading: PolicyReading;
  org: string;
  app: string;
  environment: string;
}) {
  const { revision, preset } = reading.policy;
  const label =
    revision === null
      ? 'the built-in Review everything policy'
      : `revision ${revision} of your publish policy${preset === null ? '' : ` (${presetTitle(preset)})`}`;
  return (
    <Link
      href={routes.policy(org, app, environment)}
      className="underline decoration-rule-strong underline-offset-4 hover:decoration-ink"
    >
      {label}
    </Link>
  );
}

/** What decided one part: a rule, a floor, or the outcome for anything no rule covers. */
function decidedBy(fact: FactLine): string {
  if (fact.floor !== null) return FLOOR_NAMES[fact.floor] ?? 'A floor no policy can loosen';
  if (fact.rule !== null) return `Your rule “${ruleName(fact.rule)}”`;
  return 'No rule covers it: your outcome for anything else';
}

/** Every part of the change, each with its outcome and what decided it. */
/** Facts that read the same (one per field of one page, say) shown once, with a count. */
function grouped(facts: FactLine[]): { fact: FactLine; count: number }[] {
  const groups = new Map<string, { fact: FactLine; count: number }>();
  for (const fact of facts) {
    const key = JSON.stringify([fact.summary, fact.outcome, fact.rule, fact.floor]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { fact, count: 1 });
    else group.count += 1;
  }
  return [...groups.values()];
}

export function FactList({ facts }: { facts: FactLine[] }) {
  return (
    <ul className="grid gap-px overflow-hidden rounded-md border border-rule bg-rule">
      {grouped(facts).map(({ fact, count }) => (
        <li
          key={JSON.stringify([fact.summary, fact.outcome, fact.rule, fact.floor])}
          className="grid gap-1 bg-surface px-3 py-2.5 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start sm:gap-4"
        >
          <span className="grid min-w-0 gap-0.5">
            <span className="text-sm font-semibold text-pretty">
              {capitalize(fact.summary)}
              {count > 1 && <span className="font-normal text-graphite"> ({count} parts)</span>}
            </span>
            <span className="text-xs text-pretty text-graphite">{decidedBy(fact)}</span>
          </span>
          <span className="sm:justify-self-end">
            <OutcomePill outcome={fact.outcome} />
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * How the publish policy read a change: who or what decided, why (as sentences for the
 * provider), under which revision, and, unless `compact`, every part of the change.
 */
export function PolicyReadingView({
  reading,
  org,
  app,
  environment,
  compact = false,
}: {
  reading: PolicyReading;
  org: string;
  app: string;
  environment: string;
  compact?: boolean;
}) {
  const row = reading.decision;
  const outcome = row.outcome;
  const revision = (
    <PolicyRevisionLink reading={reading} org={org} app={app} environment={environment} />
  );
  // A person decides what the policy sent to review; the reasons are the policy's.
  const byProvider = row.decidedBy === 'provider';
  const reasonsFor = byProvider ? 'review' : outcome;
  return (
    <div className="grid gap-3">
      <p className="flex items-start gap-2.5 text-[0.95rem] text-pretty">
        <StateDot tone={OUTCOMES[outcome].tone} className="mt-[0.45rem]" />
        {byProvider ? (
          <span>
            <strong className="font-semibold">{decider(row)}</strong> {decidedPhrase(row)}. It came
            to your team because {revision} sent it to review.
          </span>
        ) : (
          <span>
            <strong className="font-semibold">{decider(row)}</strong> {decidedPhrase(row)} under{' '}
            {revision}.
          </span>
        )}
      </p>
      {outcome === 'permit' && !byProvider ? (
        <p className="text-sm text-pretty">
          Every part of the change may go live on its own: {permitBecause(row.rules)}.
        </p>
      ) : reading.reasons.length > 0 ? (
        <ul className="grid list-disc gap-1 pl-5 text-sm marker:text-rule-strong">
          {reading.reasons.map((line, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- reasons may repeat
            <li key={index} className="text-pretty">
              {reasonSentence(line, reasonsFor)}
            </li>
          ))}
        </ul>
      ) : reading.factsUnavailable !== null ? (
        <p className="text-sm text-pretty">{factsUnavailableSentence(reading.factsUnavailable)}</p>
      ) : null}
      {!compact && reading.facts.length > 0 && (
        <div className="grid gap-2">
          <h3 className="text-sm font-bold">Every part of the change</h3>
          <FactList facts={reading.facts} />
        </div>
      )}
    </div>
  );
}
