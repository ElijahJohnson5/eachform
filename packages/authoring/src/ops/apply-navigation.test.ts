// arrangeMenu (ADR-0041): a menu's whole arrangement in one operation, said in the admin's words
// (labels and page names, never ids), refused where it does not fit the menu, and undone exactly
// (a new arrangement undoes to none).
import type { FeaturePlan, MenuProfile } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { MENU, PROFILE, navigationHost, navigationPlan } from '../plan/test-navigation.ts';
import { changesOf } from '../review.ts';
import { applyOps } from './apply.ts';
import { changeLines } from './changelog.ts';
import { invertOps } from './invert.ts';
import { parsePlanOps } from './parse.ts';
import type { PlanOp } from './types.ts';

const host = navigationHost();
const inputs = { catalog: host.catalog, contract: host.contract, published: null };
const full = navigationPlan(host);
/** The feature before it arranges the menu. */
const start: FeaturePlan = (() => {
  const plan = structuredClone(full);
  delete plan.navigation;
  return plan;
})();

const run = (plan: FeaturePlan, ops: PlanOp[]) => applyOps(plan, ops, inputs);
const arrange = (profile: MenuProfile | null): PlanOp => ({
  op: 'arrangeMenu',
  menu: MENU,
  profile,
});
const said = (profile: MenuProfile) =>
  changeLines(arrange(profile), start, start, host.contract, host.catalog);

describe('arrangeMenu', () => {
  it('arranges the menu and says how in the admin’s words', () => {
    const op = arrange(PROFILE);
    const result = run(start, [op]);
    expect(result.problems).toEqual([]);
    expect(result.changelog.map((line) => line.text)).toEqual([
      'Arranged the main menu: Team right after Jobs, Equipment and Reports under “Tools”, Team renamed “Crew”, Customers hidden',
    ]);
    expect(result.plan.navigation?.[MENU]).toEqual(PROFILE);
    expect(invertOps(start, [op])).toEqual([arrange(null)]);
  });

  it('gives the menu its usual order back, and undoes that too', () => {
    const op = arrange(null);
    expect(changeLines(op, full, start, host.contract, host.catalog)).toEqual([
      'Gave the main menu its usual order back',
    ]);
    expect(invertOps(full, [op])).toEqual([arrange(PROFILE)]);
    // A feature that only arranged the menu would be empty: the draft says so.
    expect(run(full, [op]).problems.map((p) => p.code)).toContain('plan.empty');
    expect(run(start, [op]).problems[0]?.code).toBe('ops.missing.menu');
  });

  it('says only what differs from the usual order', () => {
    // Usual order: Customers, Team, Reports, then feature pages.
    expect(
      said({
        items: [{ entry: 'customers' }, { entry: 'team' }, { entry: 'reports', label: 'Insights' }],
      }),
    ).toEqual(['Arranged the main menu: Reports renamed “Insights”']);
    expect(said({ items: [], hidden: [{ page: 'scheduled-jobs' }] })).toEqual([
      'Arranged the main menu: Scheduled jobs hidden',
    ]);
    expect(
      said({
        items: [
          { page: 'equipment' },
          {
            group: 'Tools',
            items: [{ entry: 'customers' }, { entry: 'team' }, { entry: 'reports' }],
          },
        ],
      }),
    ).toEqual([
      'Arranged the main menu: Equipment right after Jobs, Customers, Team and Reports under “Tools”',
    ]);
    expect(
      said({ items: [{ entry: 'customers' }, { entry: 'reports' }, { entry: 'team' }] }),
    ).toEqual(['Arranged the main menu: Team after Reports']);
    expect(said({ items: [{ entry: 'customers' }] })).toEqual([
      'Kept the main menu as the app shows it',
    ]);
  });

  it('refuses a profile that names a reserved entry, through the checker', () => {
    const result = run(start, [arrange({ items: [{ entry: 'jobs', label: 'Work' }] })]);
    expect(result.problems.map((p) => p.code)).toEqual(['plan.navigation.entry_reserved']);
  });

  it('parses like any other operation and shows in the draft’s changes', () => {
    expect(parsePlanOps({ opsVersion: 1, ops: [arrange(PROFILE)] }).ok).toBe(true);
    expect(
      parsePlanOps({
        opsVersion: 1,
        ops: [{ op: 'arrangeMenu', menu: MENU, profile: { items: 3 } }],
      }).ok,
    ).toBe(false);
    const after = run(start, [arrange(PROFILE)]).plan;
    const changes = changesOf(start, after, host.catalog);
    expect(changes.find((c) => c.kind === 'menu_arrangement')).toMatchObject({
      subject: MENU,
      before: null,
      after:
        'Arranges the main menu: Team right after Jobs, Equipment and Reports under “Tools”, Team renamed “Crew”, Customers hidden',
    });
  });
});
