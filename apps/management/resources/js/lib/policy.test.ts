import { describe, expect, it } from 'vitest';

import { reasonSentence, decisionTitle } from './decisions.ts';
import { policyDifferences } from './policy-diff.ts';
import {
  allowedActions,
  applyPreset,
  moveRule,
  permitBecause,
  permitsAnything,
  policySentence,
  presetOf,
  ruleTitle,
  setActionAllowed,
  setRuleOutcome,
  withPresetLabel,
} from './policy.ts';
import type { PolicyRule, Presets, PublishPolicy } from './policy.ts';

const BASE = {
  policyVersion: 1,
  tenants: { autoPublish: 'all' },
  publishers: 'host-decides',
  limits: { pagesPerTenant: 30, collectionsPerTenant: 20, autoPublishesPerHour: 20 },
  floors: {
    guard: 'review',
    'region.replace': 'review',
    unclassified: 'review',
    'schema.breaking': 'deny',
    'limits.exceeded': 'deny',
  },
  preview: { data: 'live-read-only' },
} as const satisfies Partial<PublishPolicy>;

function rule(id: string, fact: string | string[], then: 'permit' | 'review', extra = {}) {
  // oxlint-disable-next-line unicorn/no-thenable -- the policy schema names the outcome `then`
  return { id, when: { fact, ...extra }, then } satisfies PolicyRule;
}

// protocol/fixtures/valid/publish-policy, as the server sends the presets (no actions on).
const REVIEW_EVERYTHING: PublishPolicy = {
  ...BASE,
  preset: 'review-everything',
  rules: [],
  default: 'review',
};
const RECOMMENDED: PublishPolicy = {
  ...BASE,
  preset: 'recommended',
  rules: [
    rule('audience-outside-surface', ['audience.initial', 'audience.widened'], 'review', {
      withinSurface: false,
    }),
    rule('new-features-and-pages', ['feature.added', 'page.added', 'page.removed'], 'permit'),
    rule(
      'audience-within-surface',
      ['audience.initial', 'audience.widened', 'audience.narrowed'],
      'permit',
    ),
    rule('presentation', 'presentation', 'permit'),
    rule(
      'own-data',
      ['collection.added', 'schema.additive', 'schema.retained', 'records.operations'],
      'permit',
    ),
    rule('authorable-reads', 'resource.read', 'permit'),
    rule('no-review-actions', 'action.use', 'permit', { action: [] }),
  ],
  default: 'review',
};
const OPEN: PublishPolicy = { ...BASE, preset: 'open', rules: [], default: 'permit' };
const PRESETS: Presets = {
  'review-everything': REVIEW_EVERYTHING,
  recommended: RECOMMENDED,
  open: OPEN,
};
const name = (id: string) => ({ 'tenant-a': 'Northwind Plumbing' })[id] ?? id;

describe('presets', () => {
  it('labels a policy with the preset its rules still are, ignoring the actions switched on', () => {
    expect(presetOf(RECOMMENDED, PRESETS)).toBe('recommended');
    const withAction = setActionAllowed(RECOMMENDED, 'jobs.addInternalNote', true);
    expect(presetOf(withAction, PRESETS)).toBe('recommended');
    expect(presetOf(setRuleOutcome(RECOMMENDED, 'presentation', 'review'), PRESETS)).toBe('custom');
    expect(withPresetLabel({ ...REVIEW_EVERYTHING, default: 'permit' }, PRESETS).preset).toBe(
      'open',
    );
  });

  it('switching preset keeps limits, scope, preview and the actions switched on', () => {
    const custom: PublishPolicy = {
      ...setActionAllowed(RECOMMENDED, 'jobs.addInternalNote', true),
      limits: { ...BASE.limits, pagesPerTenant: 5 },
      tenants: { autoPublish: { only: ['tenant-a'] } },
    };
    const reviewed = applyPreset(custom, REVIEW_EVERYTHING);
    expect(reviewed.rules).toEqual([]);
    expect(reviewed.limits.pagesPerTenant).toBe(5);
    expect(reviewed.tenants).toEqual({ autoPublish: { only: ['tenant-a'] } });
    expect(allowedActions(applyPreset(reviewed, RECOMMENDED))).toEqual([]);
    expect(allowedActions(applyPreset(custom, RECOMMENDED))).toEqual(['jobs.addInternalNote']);
  });
});

describe('editing', () => {
  it('switches actions on and off in the per-action rule, adding it when missing', () => {
    const on = setActionAllowed(REVIEW_EVERYTHING, 'jobs.recordInspection', true);
    expect(on.rules).toEqual([
      rule('no-review-actions', 'action.use', 'permit', { action: ['jobs.recordInspection'] }),
    ]);
    const both = setActionAllowed(on, 'jobs.addInternalNote', true);
    expect(allowedActions(both)).toEqual(['jobs.addInternalNote', 'jobs.recordInspection']);
    expect(allowedActions(setActionAllowed(both, 'jobs.recordInspection', false))).toEqual([
      'jobs.addInternalNote',
    ]);
  });

  it('moves rules within bounds', () => {
    const moved = moveRule(RECOMMENDED, 'presentation', -1);
    expect(moved.rules.map((r) => r.id).slice(2, 4)).toEqual([
      'presentation',
      'audience-within-surface',
    ]);
    expect(moveRule(RECOMMENDED, 'audience-outside-surface', -1)).toBe(RECOMMENDED);
  });
});

describe('words', () => {
  it('names the presets’ rules plainly and others from what they match', () => {
    expect(ruleTitle(rule('audience-outside-surface', 'audience.widened', 'review'))).toBe(
      'Pages opened to people they aren’t meant for',
    );
    expect(ruleTitle(rule('mine', ['page.added', 'guard.added'], 'review'))).toBe(
      'New pages and new guards',
    );
    expect(permitBecause(['presentation'])).toBe('presentation changes only');
  });

  it('sums the policy up in a sentence', () => {
    expect(policySentence(REVIEW_EVERYTHING, 'production', name)).toBe(
      'Every tenant change in production waits for your review.',
    );
    expect(policySentence(RECOMMENDED, 'production', name)).toContain(
      'changes made only of new pages, who sees a page, presentation changes, the feature’s own records and reads you exposed go live without you',
    );
    const scoped: PublishPolicy = {
      ...RECOMMENDED,
      tenants: { autoPublish: { only: ['tenant-a'] } },
    };
    expect(policySentence(scoped, 'production', name)).toContain(
      'This applies only to Northwind Plumbing',
    );
    expect(permitsAnything(REVIEW_EVERYTHING)).toBe(false);
    expect(permitsAnything(OPEN)).toBe(true);
  });

  it('lists what a save changes, one sentence each', () => {
    const after: PublishPolicy = {
      ...setActionAllowed(setRuleOutcome(RECOMMENDED, 'presentation', 'review'), 'jobs.x', true),
      preset: 'custom',
      limits: { ...BASE.limits, autoPublishesPerHour: 5 },
      tenants: { autoPublish: { except: ['tenant-a'] } },
      preview: { data: 'synthetic' },
    };
    expect(policyDifferences(RECOMMENDED, after, name)).toEqual([
      'Now Custom (was Recommended).',
      '“Labels, titles, order and navigation”: now needs your review (was published automatically).',
      'Tenants can use jobs.x without review.',
      'Automatic publications per tenant an hour: 5 (was 20).',
      'Publishes automatically for every tenant except Northwind Plumbing (was every tenant).',
      'Studio previews show sample data (was live data, read-only).',
    ]);
    expect(policyDifferences(RECOMMENDED, RECOMMENDED)).toEqual([]);
  });
});

describe('decisions', () => {
  it('phrases why a change waits for the provider, not the tenant', () => {
    const part = { summary: 'uses the action jobs.recordInspection (records an inspection)' };
    expect(
      reasonSentence({ code: 'fact', rule: null, floor: null, message: null, ...part }, 'review'),
    ).toBe(
      'Uses the action jobs.recordInspection (records an inspection): no rule covers it, and anything else waits for your review.',
    );
    expect(
      reasonSentence(
        { code: 'fact', rule: null, floor: 'guard', message: null, summary: 'adds a check on x' },
        'review',
      ),
    ).toBe('Adds a check on x: guards always need your review.');
    expect(
      reasonSentence(
        { code: 'tenant.scope', rule: null, floor: null, summary: null, message: 'Your provider…' },
        'review',
      ),
    ).toBe('Your policy doesn’t publish automatically for this tenant.');
  });

  it('heads a decision with what happened to whom', () => {
    const row = {
      id: 'd',
      environment: 'development',
      tenant: { externalId: 'tenant-a', name: 'Northwind Plumbing' },
      feature: 'equipment-management',
      version: '1.2.0',
      kind: 'publish' as const,
      outcome: 'permit' as const,
      decidedBy: 'policy' as const,
      actor: null,
      rules: ['presentation'],
      reasons: [],
      why: [],
      alternatives: [],
      refusal: null,
      request: 'r',
      at: '2026-12-01T10:00:00Z',
    };
    expect(decisionTitle(row, 'Northwind Plumbing', 'Equipment management')).toBe(
      'Northwind Plumbing published Equipment management 1.2.0 automatically',
    );
    expect(
      decisionTitle(
        { ...row, kind: 'rollback', outcome: 'deny', decidedBy: 'provider', actor: 'Pat' },
        'Northwind Plumbing',
        'Equipment management',
      ),
    ).toBe('Pat refused restoring Equipment management to 1.2.0 for Northwind Plumbing');
  });
});
