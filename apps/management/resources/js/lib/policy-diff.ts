/** What saving one publish policy over another changes, as sentences (save step, history). */
import {
  FLOORS,
  NO_REVIEW_ACTIONS,
  OUTCOMES,
  allowedActions,
  floorLabel,
  presetTitle,
  ruleTitle,
  tenantScope,
} from '@/lib/policy.ts';
import type {
  AutoPublish,
  Outcome,
  PolicyLimits,
  PolicyRule,
  PublishPolicy,
} from '@/lib/policy.ts';
import { list } from '@/lib/vocabulary.ts';

function outcomeWords(outcome: Outcome): string {
  return OUTCOMES[outcome].label.toLowerCase();
}

/** What a rule matches, apart from the actions the switches edit. */
function matcher(rule: PolicyRule): string {
  return JSON.stringify({ ...rule.when, action: undefined });
}

/** The ids of `rules` also in `other`, in order. */
function shared(rules: PolicyRule[], other: Map<string, PolicyRule>): string[] {
  return rules.filter((rule) => other.has(rule.id)).map((rule) => rule.id);
}

function preview(policy: PublishPolicy): string {
  return (policy.preview?.data ?? 'live-read-only') === 'live-read-only'
    ? 'live data, read-only'
    : 'sample data';
}

/** What saving `after` over `before` changes, one sentence per difference. */
export function policyDifferences(
  before: PublishPolicy,
  after: PublishPolicy,
  tenantName: (id: string) => string = (id) => id,
): string[] {
  const out: string[] = [];
  if (before.preset !== after.preset)
    out.push(`Now ${presetTitle(after.preset)} (was ${presetTitle(before.preset)}).`);

  const beforeRules = new Map(before.rules.map((rule) => [rule.id, rule]));
  const afterRules = new Map(after.rules.map((rule) => [rule.id, rule]));
  for (const rule of after.rules) {
    const old = beforeRules.get(rule.id);
    if (old === undefined) {
      if (rule.id !== NO_REVIEW_ACTIONS || allowedActions(after).length === 0)
        out.push(`Adds “${ruleTitle(rule)}”: ${outcomeWords(rule.then)}.`);
      continue;
    }
    if (old.then !== rule.then)
      out.push(
        `“${ruleTitle(rule)}”: now ${outcomeWords(rule.then)} (was ${outcomeWords(old.then)}).`,
      );
    if (matcher(old) !== matcher(rule)) out.push(`Changes what “${ruleTitle(rule)}” covers.`);
  }
  for (const rule of before.rules) {
    if (!afterRules.has(rule.id) && rule.id !== NO_REVIEW_ACTIONS)
      out.push(`Removes “${ruleTitle(rule)}” (was ${outcomeWords(rule.then)}).`);
  }
  if (shared(before.rules, afterRules).join() !== shared(after.rules, beforeRules).join())
    out.push('Changes the order of the rules: the first rule that matches a change decides it.');

  const was = allowedActions(before);
  const now = allowedActions(after);
  for (const action of now.filter((name) => !was.includes(name)))
    out.push(`Tenants can use ${action} without review.`);
  for (const action of was.filter((name) => !now.includes(name)))
    out.push(`${action} needs your review again.`);

  if (before.default !== after.default)
    out.push(
      `Anything no rule covers: now ${outcomeWords(after.default)} (was ${outcomeWords(before.default)}).`,
    );

  const limits: [keyof PolicyLimits, string][] = [
    ['pagesPerTenant', 'Pages per tenant'],
    ['collectionsPerTenant', 'Kinds of records per tenant'],
    ['autoPublishesPerHour', 'Automatic publications per tenant an hour'],
  ];
  for (const [key, label] of limits) {
    if (before.limits[key] !== after.limits[key])
      out.push(`${label}: ${after.limits[key]} (was ${before.limits[key]}).`);
  }

  const scope = (autoPublish: AutoPublish) => {
    const { mode, tenants } = tenantScope(autoPublish);
    const names = list(tenants.map(tenantName)) || 'no tenant';
    if (mode === 'all') return 'every tenant';
    return mode === 'only' ? `only ${names}` : `every tenant except ${names}`;
  };
  if (JSON.stringify(before.tenants) !== JSON.stringify(after.tenants))
    out.push(
      `Publishes automatically for ${scope(after.tenants.autoPublish)} (was ${scope(before.tenants.autoPublish)}).`,
    );

  if (preview(before) !== preview(after))
    out.push(`Studio previews show ${preview(after)} (was ${preview(before)}).`);

  for (const floor of FLOORS) {
    if (before.floors[floor.key] !== after.floors[floor.key])
      out.push(`${floor.title}: ${floorLabel(after.floors[floor.key]).toLowerCase()}.`);
  }
  return out;
}
