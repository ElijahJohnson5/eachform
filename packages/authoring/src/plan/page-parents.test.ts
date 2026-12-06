// Child pages and the way back: the M5 rehearsal's equipment checkouts (a list and a board on
// Equipment, a create page and a status page opened only from it), recorded verbatim from the
// owner's run, against the reference app's committed catalog and contract.
import { readFileSync } from 'node:fs';

import { digestJson, validateValue } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan, UiTree } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { checkPlan } from './check.ts';
import { lowerPlan, pageTree } from './lower.ts';
import { pageParents } from './page-parents.ts';

const eachform = new URL('../../../../apps/reference-field-service/eachform/', import.meta.url);
const readJson = (url: URL): unknown => JSON.parse(readFileSync(url, 'utf8'));
const catalog = readJson(new URL('contracts/fieldservice.catalog.json', eachform));
const contract = readJson(new URL('contracts/fieldservice.contract.json', eachform));

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The recorded plan, checked; its pins (of the owner's run) set to this checkout's. */
function checked(edit: (pages: Record<string, unknown>) => void = () => undefined): {
  plan: FeaturePlan;
  catalog: CapabilityCatalog;
} {
  const plan = readJson(new URL('regressions/m5-equipment-checkouts.plan.json', import.meta.url));
  if (!isObject(plan) || !isObject(plan['pages'])) throw new Error('not a plan');
  plan['pins'] = { catalog: digestJson(catalog), contract: digestJson(contract) };
  edit(plan['pages']);
  const result = checkPlan({ plan, catalog, contract });
  if (!result.ok || !result.plan) {
    throw new Error(`plan has errors: ${result.diagnostics.map((d) => d.code).join(', ')}`);
  }
  validateValue('capability-catalog', catalog);
  return { plan: result.plan, catalog };
}

function children(tree: UiTree): readonly unknown[] {
  const root: unknown = tree.root;
  return isObject(root) && Array.isArray(root['children']) ? root['children'] : [];
}

/** A page of the plan, or a test failure. */
function page(plan: FeaturePlan, id: string): NonNullable<FeaturePlan['pages'][string]> {
  const found = plan.pages[id];
  if (found === undefined) throw new Error(`no page ${id}`);
  return found;
}

describe('a page opened only from one other page', () => {
  it('has that page as its parent; a page in the navigation has none', () => {
    expect([...pageParents(checked().plan)].toSorted(([a], [b]) => a.localeCompare(b))).toEqual([
      ['checkout-status', 'equipment'],
      ['equipment-checkout', 'equipment'],
    ]);
  });

  it('starts with a link back to its parent, named as the navigation names it', () => {
    const { plan, catalog: host } = checked();
    expect(children(pageTree(page(plan, 'equipment-checkout'), plan, host))[0]).toEqual({
      type: 'link',
      label: 'Back to Equipment',
      page: 'equipment',
    });
    // A top page has no way back.
    expect(JSON.stringify(pageTree(page(plan, 'equipment'), plan, host))).not.toContain('Back to');
  });

  it('has no parent when it already links back to that page', () => {
    const { plan } = checked((pages) => {
      const status = pages['checkout-status'];
      if (!isObject(status) || !Array.isArray(status['views'])) throw new Error('no views');
      status['views'] = [
        ...status['views'],
        {
          id: 'more',
          kind: 'list',
          source: { resource: 'jobs.list', input: {} },
          items: 'items',
          fields: [{ label: 'Job', value: { field: 'title' } }],
          links: [{ page: 'equipment', label: 'All equipment' }],
        },
      ];
    });
    expect(pageParents(plan).has('checkout-status')).toBe(false);
    expect(pageParents(plan).get('equipment-checkout')).toBe('equipment');
  });

  it('lowers pages without links exactly as before', () => {
    const { plan, catalog: checkedCatalog } = checked((pages) => {
      const equipment = pages['equipment'];
      if (!isObject(equipment) || !Array.isArray(equipment['views'])) throw new Error('no views');
      equipment['views'] = equipment['views'].map((view: unknown) => {
        if (!isObject(view)) return view;
        const { links: _links, ...rest } = view;
        return rest;
      });
    });
    expect(pageParents(plan).size).toBe(0);
    const files = lowerPlan(plan, checkedCatalog).files.map((file) => file.text);
    expect(files.join('\n')).not.toContain('Back to');
  });
});
