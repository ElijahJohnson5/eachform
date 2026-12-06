/**
 * The publish policy in the Console's words (ADR-0027, protocol/schemas/publish-policy.schema.json).
 * Rules, floors, presets and outcomes become sentences a provider reads without knowing the
 * change-facts vocabulary; editing helpers keep the document valid (the server checks it again).
 */
import type { Tone } from '@/components/common.tsx';
import { capitalize, list } from '@/lib/vocabulary.ts';

export type Outcome = 'permit' | 'review' | 'deny';
export type PresetName = 'review-everything' | 'recommended' | 'open';

export type PolicyMatch = {
  fact: string | string[];
  withinSurface?: boolean;
  surface?: string[];
  action?: string[];
  resource?: string[];
  hook?: string[];
  reason?: string[];
};

export type PolicyRule = {
  id: string;
  description?: string;
  when: PolicyMatch;
  then: Outcome;
};

export type AutoPublish = 'all' | { only: string[] } | { except: string[] };

export type PolicyFloors = {
  guard: 'review' | 'deny';
  'region.replace': 'review' | 'deny';
  unclassified: 'review' | 'deny';
  'schema.breaking': 'deny';
  'limits.exceeded': 'deny';
};

export type PolicyLimits = {
  pagesPerTenant: number;
  collectionsPerTenant: number;
  autoPublishesPerHour: number;
};

export type PublishPolicy = {
  policyVersion: 1;
  preset: PresetName | 'custom';
  tenants: { autoPublish: AutoPublish };
  publishers: 'host-decides';
  rules: PolicyRule[];
  default: Outcome;
  limits: PolicyLimits;
  floors: PolicyFloors;
  preview?: { data: 'live-read-only' | 'synthetic' };
};

/** The per-action rule the "Tenants can use without review" switches edit. */
export const NO_REVIEW_ACTIONS = 'no-review-actions';

export const OUTCOMES: Record<Outcome, { label: string; verb: string; tone: Tone }> = {
  permit: { label: 'Published automatically', verb: 'Publish', tone: 'ok' },
  review: { label: 'Needs your review', verb: 'Review', tone: 'warn' },
  deny: { label: 'Refused', verb: 'Refuse', tone: 'bad' },
};

export const PRESETS: Record<PresetName, { title: string; sentence: string }> = {
  'review-everything': {
    title: 'Review everything',
    sentence: 'Every change a tenant publishes waits for your approval, as before policies.',
  },
  recommended: {
    title: 'Recommended',
    sentence:
      'Changes that stay within what you already exposed go live on their own; anything else waits for you.',
  },
  open: {
    title: 'Open',
    sentence: 'Everything goes live on its own, except what the safety floors always stop.',
  },
};

const PRESET_NAMES: readonly PresetName[] = ['review-everything', 'recommended', 'open'];

export function isPresetName(value: string): value is PresetName {
  return PRESET_NAMES.some((name) => name === value);
}

export function presetTitle(preset: string): string {
  return isPresetName(preset) ? PRESETS[preset].title : 'Custom';
}

/** The rules the presets ship, in the words the rule table uses. */
const KNOWN_RULES: Record<string, { title: string; short: string; detail: string }> = {
  'audience-outside-surface': {
    title: 'Pages opened to people they aren’t meant for',
    short: 'pages opened beyond their roles',
    detail:
      'A page shown to roles outside the ones that kind of page is for, such as technicians on a supervisors’ page.',
  },
  'hidden-menu-entries': {
    title: 'Entries hidden from your app’s menu',
    short: 'hidden menu entries',
    detail:
      'A tenant hides one of your menu entries from their team. Its pages still open for everyone your app allows.',
  },
  'new-features-and-pages': {
    title: 'New features and pages, and removed pages',
    short: 'new pages',
    detail: 'A tenant adds a feature of their own, adds a page to one, or removes a page.',
  },
  'audience-within-surface': {
    title: 'Who sees a page, within the roles it’s meant for',
    short: 'who sees a page',
    detail: 'Choosing which of a page’s intended roles see it.',
  },
  presentation: {
    title: 'Labels, titles, order and navigation',
    short: 'presentation changes',
    detail:
      'How pages look: renamed or reordered fields, hidden fields, filters and sorting over the feature’s own records, navigation entries, and the order, names and groups of your menu.',
  },
  'own-data': {
    title: 'The feature’s own records',
    short: 'the feature’s own records',
    detail:
      'New kinds of records, new optional fields, and what the feature’s pages let people do with them.',
  },
  'authorable-reads': {
    title: 'Reading your app’s data',
    short: 'reads you exposed',
    detail:
      'Only data you already exposed to Studio. Your app still checks each person’s access on every read.',
  },
  [NO_REVIEW_ACTIONS]: {
    title: 'Actions you allow without review',
    short: 'actions you allow',
    detail: 'The actions switched on under Actions.',
  },
};

const FACTS: Record<string, string> = {
  'feature.added': 'new features',
  'page.added': 'new pages',
  'page.removed': 'removed pages',
  'audience.initial': 'who sees a new page',
  'audience.widened': 'opening a page to more roles',
  'audience.narrowed': 'closing a page to some roles',
  presentation: 'presentation changes',
  'collection.added': 'new kinds of records',
  'schema.additive': 'new optional fields',
  'schema.retained': 'fields records keep after a restore',
  'schema.breaking': 'changes that break saved records',
  'records.operations': 'what pages can do with records',
  'resource.read': 'reading your app’s data',
  'action.use': 'using your app’s actions',
  'guard.added': 'new guards',
  'guard.changed': 'changed guards',
  'guard.removed': 'removed guards',
  'automation.added': 'automations',
  'region.replace': 'replacing part of your app',
  'navigation.arrange': 'arranging your app’s menu',
  'navigation.hide': 'hiding entries of your app’s menu',
  unclassified: 'changes Eachform can’t classify',
};

export function facts(rule: PolicyRule): string[] {
  return typeof rule.when.fact === 'string' ? [rule.when.fact] : rule.when.fact;
}

/** A rule as the table names it: the presets' rules by name, others from what they match. */
export function ruleTitle(rule: PolicyRule): string {
  const known = KNOWN_RULES[rule.id];
  if (known !== undefined) return known.title;
  const what = capitalize(list(facts(rule).map((fact) => FACTS[fact] ?? fact)));
  const qualifiers = [
    rule.when.withinSurface === false ? 'outside the roles the page is meant for' : null,
    rule.when.withinSurface === true ? 'within the roles the page is meant for' : null,
    rule.when.action === undefined ? null : `only ${list(rule.when.action) || 'no actions'}`,
    rule.when.resource === undefined ? null : `only ${list(rule.when.resource) || 'no data'}`,
    rule.when.surface === undefined ? null : `on ${list(rule.when.surface)} pages`,
    rule.when.hook === undefined ? null : `on ${list(rule.when.hook)}`,
  ].filter((part): part is string => part !== null);
  return qualifiers.length === 0 ? what : `${what}, ${qualifiers.join(', ')}`;
}

/** A rule named by id, as the rule table names it (the presets' rules; others by id). */
export function ruleName(id: string): string {
  return KNOWN_RULES[id]?.title ?? id;
}

export function ruleDetail(rule: PolicyRule): string | null {
  return KNOWN_RULES[rule.id]?.detail ?? rule.description ?? null;
}

/** A matched rule in a few words, for "published automatically: presentation changes only". */
export function ruleShort(id: string): string {
  return KNOWN_RULES[id]?.short ?? capitalize(id.replaceAll('-', ' ')).toLowerCase();
}

/** Why the policy published something on its own, from the rules it matched. */
export function permitBecause(rules: readonly string[]): string {
  if (rules.length === 0) return 'your policy publishes everything it doesn’t stop';
  if (rules.length === 1) return `${ruleShort(rules[0] ?? '')} only`;
  return list(rules.map(ruleShort));
}

export interface FloorRow {
  key: keyof PolicyFloors;
  title: string;
  why: string;
}

/** The floors no policy can loosen, read-only, with why they exist. */
export const FLOORS: FloorRow[] = [
  {
    key: 'guard',
    title: 'Guards, which can stop people in your app',
    why: 'A guard can block your app’s own actions, so a person always decides. Eachform never publishes one on its own.',
  },
  {
    key: 'unclassified',
    title: 'Changes Eachform can’t classify',
    why: 'What can’t be worked out automatically, a person looks at.',
  },
  {
    key: 'region.replace',
    title: 'Replacing a part of your app',
    why: 'Taking over a part of your own screens always needs your eyes.',
  },
  {
    key: 'schema.breaking',
    title: 'Changes that would break records tenants already saved',
    why: 'The tenant is told how to make the change safely, for example by making a new field optional.',
  },
  {
    key: 'limits.exceeded',
    title: 'Going past your limits',
    why: 'A tenant past the page or record limits below can’t publish more until something is removed.',
  },
];

export function floorLabel(outcome: 'review' | 'deny'): string {
  return outcome === 'deny' ? 'Always refused' : 'Always needs your review';
}

export function allowedActions(policy: PublishPolicy): string[] {
  return policy.rules.find((rule) => rule.id === NO_REVIEW_ACTIONS)?.when.action ?? [];
}

/** The draft with `action` switched on or off in the per-action rule (added when missing). */
export function setActionAllowed(
  policy: PublishPolicy,
  action: string,
  allowed: boolean,
): PublishPolicy {
  const current = allowedActions(policy);
  const next = allowed
    ? [...new Set([...current, action])].toSorted()
    : current.filter((name) => name !== action);
  const exists = policy.rules.some((rule) => rule.id === NO_REVIEW_ACTIONS);
  const rules = exists
    ? policy.rules.map((rule) => withActions(rule, next))
    : [...policy.rules, actionsRule(next)];
  return { ...policy, rules };
}

/** `rule` with the actions it names (only the per-action rule is changed). */
function withActions(rule: PolicyRule, actions: string[]): PolicyRule {
  return rule.id === NO_REVIEW_ACTIONS
    ? { ...rule, when: { ...rule.when, action: actions } }
    : rule;
}

/** The per-action rule as the Recommended preset ships it, naming `actions`. */
function actionsRule(actions: string[]): PolicyRule {
  return {
    id: NO_REVIEW_ACTIONS,
    when: { fact: 'action.use', action: actions },
    // oxlint-disable-next-line unicorn/no-thenable -- the policy schema names the outcome `then`
    then: 'permit',
  };
}

function sameRules(a: PolicyRule[], b: PolicyRule[]): boolean {
  const normal = (rules: PolicyRule[]) =>
    JSON.stringify(
      rules.map((rule) =>
        rule.id === NO_REVIEW_ACTIONS ? { ...rule, when: { ...rule.when, action: [] } } : rule,
      ),
    );
  return normal(a) === normal(b);
}

export type Presets = Partial<Record<PresetName, PublishPolicy>>;

/** Which preset the rules and default still are, if any (the label is for people). */
export function presetOf(policy: PublishPolicy, presets: Presets): PresetName | 'custom' {
  for (const name of PRESET_NAMES) {
    const preset = presets[name];
    if (
      preset !== undefined &&
      preset.default === policy.default &&
      sameRules(preset.rules, policy.rules)
    )
      return name;
  }
  return 'custom';
}

/** The policy labelled with the preset its rules still are (or `custom`). */
export function withPresetLabel(policy: PublishPolicy, presets: Presets): PublishPolicy {
  return { ...policy, preset: presetOf(policy, presets) };
}

/**
 * The draft switched to a preset: its rules and default, keeping this policy's limits, tenant
 * scope, preview setting, stricter floors and the actions switched on.
 */
export function applyPreset(policy: PublishPolicy, preset: PublishPolicy): PublishPolicy {
  const next: PublishPolicy = {
    ...policy,
    preset: preset.preset,
    rules: preset.rules,
    default: preset.default,
  };
  const actions = allowedActions(policy);
  if (actions.length === 0 || !preset.rules.some((rule) => rule.id === NO_REVIEW_ACTIONS))
    return next;
  return {
    ...next,
    rules: next.rules.map((rule) => withActions(rule, actions)),
  };
}

function withOutcome(rule: PolicyRule, outcome: Outcome): PolicyRule {
  // oxlint-disable-next-line unicorn/no-thenable -- the policy schema names the outcome `then`
  return { ...rule, then: outcome };
}

export function setRuleOutcome(policy: PublishPolicy, id: string, then: Outcome): PublishPolicy {
  return {
    ...policy,
    rules: policy.rules.map((rule) => (rule.id === id ? withOutcome(rule, then) : rule)),
  };
}

export function moveRule(policy: PublishPolicy, id: string, by: -1 | 1): PublishPolicy {
  const index = policy.rules.findIndex((rule) => rule.id === id);
  const target = index + by;
  if (index < 0 || target < 0 || target >= policy.rules.length) return policy;
  const rules = [...policy.rules];
  const [moved] = rules.splice(index, 1);
  if (moved !== undefined) rules.splice(target, 0, moved);
  return { ...policy, rules };
}

export function tenantScope(autoPublish: AutoPublish): {
  mode: 'all' | 'only' | 'except';
  tenants: string[];
} {
  if (autoPublish === 'all') return { mode: 'all', tenants: [] };
  if ('only' in autoPublish) return { mode: 'only', tenants: autoPublish.only };
  return { mode: 'except', tenants: autoPublish.except };
}

export function scopeOf(mode: 'all' | 'only' | 'except', tenants: string[]): AutoPublish {
  if (mode === 'all') return 'all';
  return mode === 'only' ? { only: tenants } : { except: tenants };
}

/** Whether the policy publishes anything on its own. */
export function permitsAnything(policy: PublishPolicy): boolean {
  return policy.default === 'permit' || policy.rules.some((rule) => rule.then === 'permit');
}

/** The whole policy in a sentence or two: what goes live without the provider. */
export function policySentence(
  policy: PublishPolicy,
  environment: string,
  tenantName: (id: string) => string,
): string {
  const permitted = policy.rules.filter(
    (rule) =>
      rule.then === 'permit' &&
      !(rule.id === NO_REVIEW_ACTIONS && allowedActions(policy).length === 0),
  );
  let head: string;
  if (policy.default === 'permit') {
    const held = policy.rules.filter((rule) => rule.then !== 'permit');
    head =
      held.length === 0
        ? `Tenant changes in ${environment} go live without you, except guards, changes Eachform can’t classify, breaking changes and anything past your limits.`
        : `Tenant changes in ${environment} go live without you, except ${list(held.map((rule) => ruleTitle(rule).toLowerCase()))} and what the floors always stop.`;
  } else if (permitted.length === 0) {
    head = `Every tenant change in ${environment} waits for your review.`;
  } else {
    head = `In ${environment}, changes made only of ${list(permitted.map((rule) => ruleShort(rule.id)))} go live without you. Anything else ${policy.default === 'deny' ? 'is refused' : 'waits for your review'}.`;
  }
  const scope = tenantScope(policy.tenants.autoPublish);
  if (scope.mode === 'all' || !permitsAnything(policy)) return head;
  const names = list(scope.tenants.map(tenantName)) || 'no tenant';
  return scope.mode === 'only'
    ? `${head} This applies only to ${names}; other tenants’ changes wait for review.`
    : `${head} ${capitalize(names)} ${scope.tenants.length === 1 ? 'is' : 'are'} left out: their changes wait for review.`;
}
