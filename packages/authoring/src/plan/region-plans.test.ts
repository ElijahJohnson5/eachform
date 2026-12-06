import { regionTreeProblems, validateValue } from '@eachform/protocol';
import type { FeaturePlan, PlanRegion } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { changesOf } from '../review.ts';
import { checkPlan } from './check.ts';
import { lowerPlan } from './lower.ts';
import { REGION, regionHost, regionPlan } from './test-regions.ts';

const host = regionHost();

function check(plan: FeaturePlan) {
  return checkPlan({ plan, catalog: host.catalog, contract: host.contract });
}

function withRegion(edit: (region: PlanRegion) => void): FeaturePlan {
  const plan = regionPlan(host);
  const region = plan.regions?.[REGION];
  if (region) edit(region);
  return plan;
}

const codes = (plan: FeaturePlan): string[] => check(plan).diagnostics.map((d) => d.code);

describe('region plans', () => {
  it('checks a plan that only rearranges a region', () => {
    const result = check(regionPlan(host));
    expect(result.diagnostics.map((d) => `${d.pointer} ${d.message}`)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('lowers the layout to one region tree the protocol accepts', () => {
    const plan = regionPlan(host);
    const bundle = lowerPlan(plan, host.catalog);
    expect(bundle.manifest.ui).toEqual({
      [REGION]: { path: 'regions/job-details-main.json', digest: expect.any(String) },
    });
    expect(bundle.manifest.requires.slots).toEqual({ [REGION]: '^1.0.0' });
    expect(bundle.manifest.requires.components).toEqual({
      jobChecklist: '^1.0.0',
      jobPhotos: '^1.0.0',
    });
    expect(bundle.manifest.description).toBe('Rearranges: The job page.');
    const file = bundle.files.find((f) => f.path === 'regions/job-details-main.json');
    const tree: unknown = JSON.parse(file?.text ?? 'null');
    validateValue('ui-tree', tree);
    expect(tree).toMatchObject({
      data: { equipment: { query: { collection: 'equipment' } } },
      root: {
        type: 'stack',
        children: [
          { type: 'columns', children: [{ type: 'hostBlock', block: 'jobChecklist' }, {}] },
          { type: 'hostBlock', block: 'jobPhotos' },
        ],
      },
    });
    const rules = host.contract.slots[REGION]?.region;
    expect(rules).toBeDefined();
    expect(regionTreeProblems(tree, rules, bundle.manifest.requires.components)).toEqual([]);
  });

  it('refuses blocks and views the region does not have, or places twice', () => {
    expect(
      codes(
        withRegion((r) => {
          r.layout = [{ cells: [{ block: 'jobMissing' }, { view: 'nope' }] }];
        }),
      ),
    ).toEqual(expect.arrayContaining(['plan.region.block_unknown', 'plan.region.view_unknown']));
    expect(
      codes(
        withRegion((r) => {
          r.layout = [{ cells: [{ block: 'jobPhotos' }] }, { cells: [{ block: 'jobPhotos' }] }];
        }),
      ),
    ).toContain('plan.region.block_twice');
  });

  it('refuses a region the app does not have, and an empty plan', () => {
    const plan = regionPlan(host);
    const layout = plan.regions?.[REGION];
    if (layout) plan.regions = { 'job.details.side': layout };
    expect(codes(plan)).toContain('plan.region.unavailable');
    const empty = regionPlan(host);
    delete empty.regions;
    delete empty.collections;
    expect(codes(empty)).toContain('plan.empty');
  });

  it('keeps region views read only', () => {
    const plan = withRegion((r) => {
      r.views = [
        {
          id: 'equipment',
          kind: 'create',
          collection: 'equipment',
          anchor: { context: 'jobId' },
          fields: [{ field: 'name', label: 'Name' }],
        },
      ];
    });
    expect(codes(plan)).toContain('plan.region.view_kind');
  });

  it('lists a layout change in the draft’s changes, in the tenant’s words', () => {
    const plan = regionPlan(host);
    const base: FeaturePlan = { ...plan, regions: {} };
    expect(changesOf(base, plan, host.catalog)).toEqual([
      {
        kind: 'region_layout',
        subject: REGION,
        before: null,
        after: 'Rearranges the job page: checklist first, equipment beside it, summary hidden',
      },
    ]);
    expect(changesOf(plan, base, host.catalog)).toMatchObject([
      {
        kind: 'region_layout',
        before: 'custom',
        after: 'Gives the job page its usual layout back',
      },
    ]);
  });
});
