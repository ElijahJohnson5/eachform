// replaceRegion (ADR-0031): a region's whole layout in one operation, said in the admin's words,
// refused where the region does not fit, and undone exactly (a new layout undoes to none).
import type { FeaturePlan, PlanRegion } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { REGION, regionHost, regionPlan } from '../plan/test-regions.ts';
import { applyOps } from './apply.ts';
import { changeLines } from './changelog.ts';
import { invertOps } from './invert.ts';
import { parsePlanOps } from './parse.ts';
import type { PlanOp } from './types.ts';

const host = regionHost();
const inputs = { catalog: host.catalog, contract: host.contract, published: null };
const full = regionPlan(host);
const LAYOUT: PlanRegion = full.regions?.[REGION] ?? { layout: [{ cells: [{ block: 'x' }] }] };
/** The plan with its collection but no layout yet. */
const start: FeaturePlan = (() => {
  const plan = structuredClone(full);
  delete plan.regions;
  plan.pages = {};
  return plan;
})();

const run = (plan: FeaturePlan, ops: PlanOp[]) => applyOps(plan, ops, inputs);

describe('replaceRegion', () => {
  it('rearranges the region and says how in the admin’s words', () => {
    const op: PlanOp = { op: 'replaceRegion', region: REGION, definition: LAYOUT };
    const result = run(start, [op]);
    expect(result.problems).toEqual([]);
    expect(result.changelog.map((line) => line.text)).toEqual([
      'Rearranged the job page: checklist first, equipment beside it, summary hidden',
    ]);
    expect(result.plan.regions?.[REGION]).toEqual(LAYOUT);
    expect(invertOps(start, [op])).toEqual([
      { op: 'replaceRegion', region: REGION, definition: null },
    ]);
  });

  it('gives the region its usual layout back, and undoes that too', () => {
    const op: PlanOp = { op: 'replaceRegion', region: REGION, definition: null };
    expect(changeLines(op, full, start, host.contract, host.catalog)).toEqual([
      'Gave the job page its usual layout back',
    ]);
    expect(invertOps(full, [op])).toEqual([
      { op: 'replaceRegion', region: REGION, definition: LAYOUT },
    ]);
    // A feature that only rearranged the region would be empty: the draft says so.
    expect(run(full, [op]).problems.map((p) => p.code)).toContain('plan.empty');
    expect(run(start, [op]).problems[0]?.code).toBe('ops.missing.region');
  });

  it('says moves and new rows plainly', () => {
    const op: PlanOp = {
      op: 'replaceRegion',
      region: REGION,
      definition: {
        layout: [
          { cells: [{ block: 'jobSummary' }] },
          { cells: [{ block: 'jobPhotos' }] },
          { cells: [{ block: 'jobChecklist' }] },
          { cells: [{ view: 'equipment' }] },
        ],
        ...(LAYOUT.views ? { views: LAYOUT.views } : {}),
      },
    };
    expect(run(start, [op]).changelog.map((line) => line.text)).toEqual([
      'Rearranged the job page: checklist after photos, equipment below it',
    ]);
  });

  it('refuses a layout the region cannot take, naming the problem', () => {
    const op: PlanOp = {
      op: 'replaceRegion',
      region: REGION,
      definition: { layout: [{ cells: [{ block: 'jobMissing' }] }] },
    };
    const result = run(start, [op]);
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => [p.code, p.op])).toContainEqual([
      'plan.region.block_unknown',
      0,
    ]);
  });

  it('parses the operation from a model’s JSON and refuses malformed layouts', () => {
    const ok = parsePlanOps({
      opsVersion: 1,
      ops: [{ op: 'replaceRegion', region: REGION, definition: null }],
    });
    expect(ok.ok).toBe(true);
    const bad = parsePlanOps({
      opsVersion: 1,
      ops: [{ op: 'replaceRegion', region: REGION, definition: { layout: [] } }],
    });
    expect(bad.ok).toBe(false);
  });
});
