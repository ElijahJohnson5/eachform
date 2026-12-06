// Child pages (ADR-0039): the M5 rehearsal's equipment checkouts (a list and a board on
// Equipment, a create page and a status page opened only from it), recorded verbatim from the
// owner's run, against the reference app's committed catalog and contract.
import { describe, expect, it } from 'vitest';

import { previewOf } from '../preview.ts';
import { lowerPlan, pageTree } from './lower.ts';
import { pageParents } from './page-parents.ts';
import { checked, isObject, page } from './test-m5-plan.ts';

describe('a page opened only from one other page', () => {
  it('has that page as its parent; a page in the navigation has none', () => {
    expect([...pageParents(checked().plan)].toSorted(([a], [b]) => a.localeCompare(b))).toEqual([
      ['checkout-status', 'equipment'],
      ['equipment-checkout', 'equipment'],
    ]);
  });

  it('names its parent in the manifest; the host draws the way back (ADR-0039)', () => {
    const { plan, catalog: host } = checked();
    const { manifest } = lowerPlan(plan, host);
    expect(manifest.pages?.['equipment-checkout']?.parent).toBe('equipment');
    expect(manifest.pages?.['checkout-status']?.parent).toBe('equipment');
    expect(manifest.pages?.['equipment']?.parent).toBeUndefined();
    // No link back in the tree: breadcrumbs replace it.
    const tree = pageTree(page(plan, 'equipment-checkout'), plan, host);
    expect(JSON.stringify(tree)).not.toContain('Back to');
    expect(isObject(tree.root) && tree.root['type']).toBe('form');
  });

  it('names its parent in the draft preview, so Studio nests it (ADR-0039)', () => {
    const { plan, catalog: host } = checked();
    const parents = previewOf(lowerPlan(plan, host), undefined, plan).pages.map((p) => [
      p.id,
      p.parent,
    ]);
    expect(parents).toContainEqual(['equipment-checkout', 'equipment']);
    expect(parents).toContainEqual(['equipment', null]);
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
    expect(files.join('\n')).not.toMatch(/"parent"|"done"/);
  });
});
