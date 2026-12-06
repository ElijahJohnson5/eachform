import { describe, expect, it } from 'vitest';

import { regionsOutline } from './outline-regions.ts';
import { checkPlan } from './plan/check.ts';
import { REGION, regionHost, regionPlan } from './plan/test-regions.ts';

const host = regionHost();

describe('regionsOutline', () => {
  it('lists the region with its labelled blocks in their usual order and the draft layout', () => {
    const plan = regionPlan(host);
    const [region] = regionsOutline(plan, host.catalog);
    expect(region).toMatchObject({
      name: REGION,
      label: 'The job page',
      blocks: [
        { block: 'jobSummary', label: 'Summary' },
        { block: 'jobChecklist', label: 'Checklist' },
        { block: 'jobPhotos', label: 'Photos' },
      ],
      layout: plan.regions?.[REGION],
    });
    expect(region?.panels.map((panel) => panel.id)).toEqual(['equipment']);
  });

  it('suggests a list of a collection the region can show, which the checker accepts', () => {
    const plan = regionPlan(host);
    delete plan.regions;
    const [region] = regionsOutline(plan, host.catalog);
    expect(region?.layout).toBeNull();
    const panel = region?.panels[0];
    expect(panel).toMatchObject({
      id: 'equipment',
      view: { kind: 'list', collection: 'equipment' },
    });
    plan.regions = {
      [REGION]: {
        layout: [{ cells: [{ block: 'jobChecklist' }, { view: 'equipment' }] }],
        ...(panel ? { views: [panel.view] } : {}),
      },
    };
    const result = checkPlan({ plan, catalog: host.catalog, contract: host.contract });
    expect(result.diagnostics).toEqual([]);
  });
});
