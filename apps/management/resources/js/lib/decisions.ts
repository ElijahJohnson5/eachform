/**
 * Publish policy decisions in the provider's words: why a change went live, waits or was refused,
 * and who decided. The evaluator's own reasons are written for the tenant; these are phrased
 * from what decided each part (src/actions/console_reasons.rs).
 */
import { OUTCOMES, ruleName } from '@/lib/policy.ts';
import type { Outcome } from '@/lib/policy.ts';
import { capitalize } from '@/lib/vocabulary.ts';
import type { DecisionRow, ReasonLine } from '@/types/policy.ts';

const FLOOR_BECAUSE: Record<string, string> = {
  guard: 'guards always need your review',
  unclassified: 'Eachform can’t classify it, so a person looks at it',
  'region.replace': 'replacing a part of your app always needs your review',
  'schema.breaking': 'records tenants already saved couldn’t follow it, so it’s always refused',
  'limits.exceeded': 'it goes past your limits, which is always refused',
};

/** What a floor is, for the parts it decided. */
export const FLOOR_NAMES: Record<string, string> = {
  guard: 'Guards always need your review',
  unclassified: 'Changes Eachform can’t classify always need your review',
  'region.replace': 'Replacing a part of your app always needs your review',
  'schema.breaking': 'Changes that would break saved records are always refused',
  'limits.exceeded': 'Going past your limits is always refused',
};

/** Why the change's facts couldn't be worked out (the change then waits for review). */
export function factsUnavailableSentence(code: string | null): string {
  switch (code) {
    case 'catalog_unavailable':
      return 'Eachform couldn’t work out what it changes: the capability catalog it was planned with isn’t registered here, so it waits for your review.';
    case 'stale_catalog':
      return 'Eachform couldn’t work out what it changes: its capability catalog belongs to another contract than the active one, so it waits for your review.';
    case 'stale_contract':
      return 'Eachform couldn’t work out what it changes: the environment has no active contract, so it waits for your review.';
    case 'legacy_request':
      return 'It was requested before publish policies, so it waits for your review.';
    default:
      return 'Eachform couldn’t work out what it changes, so it waits for your review.';
  }
}

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** One reason for a review or a refusal, for the provider. */
export function reasonSentence(line: ReasonLine, outcome: Outcome): string {
  const part = capitalize(line.summary ?? 'A part of the change');
  switch (line.code) {
    case 'fact':
      if (line.floor !== null)
        return `${part}: ${FLOOR_BECAUSE[line.floor] ?? 'this kind of change always needs your review'}.`;
      if (line.rule !== null)
        return outcome === 'deny'
          ? `${part}: your rule “${ruleName(line.rule)}” refuses it.`
          : `${part}: your rule “${ruleName(line.rule)}” sends it to review.`;
      return outcome === 'deny'
        ? `${part}: no rule covers it, and anything else is refused.`
        : `${part}: no rule covers it, and anything else waits for your review.`;
    case 'tenant.scope':
      return 'Your policy doesn’t publish automatically for this tenant.';
    case 'rate.limit':
      return 'This tenant reached your limit of automatic publications for the hour.';
    case 'no.facts':
      return 'It changes nothing a rule covers, so it takes your outcome for anything else.';
    case 'floor.guard':
      return 'It carries a guard, and guards always need your review.';
    case 'facts.unavailable':
      return factsUnavailableSentence(line.summary);
    default:
      return sentence(line.message ?? OUTCOMES[outcome].label);
  }
}

/** "Your publish policy", "Ada Lovelace": who or what made the decision. */
export function decider(row: Pick<DecisionRow, 'decidedBy' | 'actor'>): string {
  return row.decidedBy === 'policy' ? 'Your publish policy' : (row.actor ?? 'Someone on your team');
}

/** The outcome as a past-tense verb phrase: "published it automatically", "refused it". */
export function decidedPhrase(row: Pick<DecisionRow, 'decidedBy' | 'outcome' | 'kind'>): string {
  const what = row.kind === 'rollback' ? 'the restore' : 'it';
  if (row.decidedBy === 'policy') {
    if (row.outcome === 'permit')
      return row.kind === 'rollback' ? 'restored it automatically' : 'published it automatically';
    return row.outcome === 'deny' ? `refused ${what}` : `sent ${what} to your review`;
  }
  return row.outcome === 'deny' ? `refused ${what}` : `approved ${what}`;
}

/** A decision as a headline about the tenant: "Northwind published Equipment 1.2.0 automatically". */
export function decisionTitle(row: DecisionRow, tenant: string, feature: string): string {
  const subject = `${feature} ${row.version}`;
  const restore = row.kind === 'rollback';
  if (row.decidedBy === 'policy') {
    if (row.outcome === 'permit')
      return restore
        ? `${tenant} restored ${feature} to ${row.version} automatically`
        : `${tenant} published ${subject} automatically`;
    if (row.outcome === 'deny')
      return restore
        ? `Your policy refused ${tenant}’s restore of ${feature} to ${row.version}`
        : `Your policy refused ${tenant}’s ${subject}`;
    return restore
      ? `${tenant} asked to restore ${feature} to ${row.version}`
      : `${tenant} asked to publish ${subject}`;
  }
  const who = row.actor ?? 'Your team';
  const verb = row.outcome === 'deny' ? 'refused' : 'approved';
  return restore
    ? `${who} ${verb} restoring ${feature} to ${row.version} for ${tenant}`
    : `${who} ${verb} ${subject} for ${tenant}`;
}
