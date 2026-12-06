import { menuTreeProblems, validateValue } from '@eachform/protocol';
import type { FeaturePlan, MenuProfile } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { checkPlan } from './check.ts';
import { lowerPlan } from './lower.ts';
import { MENU, PROFILE, navigationHost, navigationPlan } from './test-navigation.ts';
import { regionHost, regionPlan } from './test-regions.ts';

const host = navigationHost();

function check(plan: FeaturePlan, on = host) {
  return checkPlan({ plan, catalog: on.catalog, contract: on.contract });
}

const codes = (profile: MenuProfile, on = host): string[] =>
  check(navigationPlan(on, profile), on).diagnostics.map((d) => d.code);

describe('menu plans', () => {
  it('checks a plan that only arranges the menu', () => {
    const result = check(navigationPlan(host));
    expect(result.diagnostics.map((d) => `${d.pointer} ${d.message}`)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('lowers the profile to one menu tree the protocol and the contract accept', () => {
    const bundle = lowerPlan(navigationPlan(host), host.catalog);
    expect(bundle.manifest.ui).toEqual({
      [MENU]: { path: 'navigation/app-navigation.json', digest: expect.any(String) },
    });
    expect(bundle.manifest.requires.slots).toEqual({ [MENU]: '^1.0.0' });
    expect(bundle.manifest.permissions).toEqual([]);
    expect(bundle.manifest.description).toBe('Rearranges: The main menu.');
    const file = bundle.files.find((f) => f.path === 'navigation/app-navigation.json');
    const tree: unknown = JSON.parse(file?.text ?? 'null');
    validateValue('ui-tree', tree);
    expect(tree).toEqual({ protocol: 1, data: {}, root: { type: 'menu', ...PROFILE } });
    const rules = host.contract.slots[MENU]?.menu;
    if (rules === undefined) throw new Error('no menu');
    expect(menuTreeProblems(tree, rules)).toEqual([]);
  });

  it('lowers equal profiles to equal bytes, and leaves plans without a menu unchanged', () => {
    const a = lowerPlan(navigationPlan(host), host.catalog);
    const b = lowerPlan(navigationPlan(host, JSON.parse(JSON.stringify(PROFILE))), host.catalog);
    expect(b.manifestDigest).toBe(a.manifestDigest);
    // A plan without `navigation` lowers to exactly the bytes it did before menus existed (the
    // digest the lowering gave at 43f3273, before this change).
    const regions = regionHost();
    const plan = regionPlan(regions);
    expect(lowerPlan(plan, regions.catalog).manifestDigest).toMatchInlineSnapshot(
      `"sha256:15428ee3da23f4b30b25bae29b6d54de0b5dfd2b0709297955686858e3dc09cd"`,
    );
  });

  it('refuses entries the menu does not have or fixes, and pages in a menu without them', () => {
    expect(codes({ items: [{ entry: 'billing' }] })).toEqual(['plan.navigation.entry_unknown']);
    expect(codes({ items: [{ entry: 'team' }], hidden: [{ entry: 'jobs' }] })).toEqual([
      'plan.navigation.entry_reserved',
    ]);
    expect(codes({ items: [{ entry: 'customize', label: 'Settings' }] })).toEqual([
      'plan.navigation.entry_reserved',
    ]);
    const noPages = navigationHost(undefined, { pages: false });
    expect(codes({ items: [{ page: 'equipment' }] }, noPages)).toEqual(['plan.navigation.pages']);
  });

  it('refuses a link named twice, groups that share a name, and a profile of nothing', () => {
    expect(codes({ items: [{ entry: 'team' }], hidden: [{ entry: 'team' }] })).toEqual([
      'plan.navigation.twice',
    ]);
    expect(
      codes({
        items: [
          { group: 'Tools', items: [{ entry: 'team' }] },
          { group: 'tools', items: [{ entry: 'reports' }] },
        ],
      }),
    ).toEqual(['plan.navigation.group_twice']);
    expect(codes({ items: [] })).toEqual(['plan.navigation.empty']);
  });

  it('warns about a new name another link already has', () => {
    const result = check(navigationPlan(host, { items: [{ entry: 'reports', label: 'Team' }] }));
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toMatchObject([
      {
        code: 'plan.navigation.label_taken',
        severity: 'warning',
        pointer: `/navigation/${MENU}/items/0/label`,
      },
    ]);
    expect(codes({ items: [{ entry: 'team', label: 'Team' }] })).toEqual([]);
  });

  it('refuses a slot that is not a menu, a menu not offered to plans, and guards beside it', () => {
    const plan = navigationPlan(host);
    plan.navigation = { 'job.side': PROFILE };
    expect(check(plan).diagnostics.map((d) => d.code)).toEqual(['plan.navigation.unavailable']);
    const closed = navigationHost((catalog) => {
      const menu = catalog.capabilities[`slot:${MENU}`];
      if (menu) menu.authorable = false;
    });
    expect(codes(PROFILE, closed)).toEqual(['plan.navigation.unavailable']);
  });
});
