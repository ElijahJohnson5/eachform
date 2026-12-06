import { describe, expect, it } from 'vitest';

import { contextReads, pagePlace } from './page-place.ts';

const PAGES = [
  {
    slug: 'equipment',
    title: 'Equipment',
    tree: { data: { jobs: { resource: 'jobs.list', input: {} } } },
  },
  {
    slug: 'equipment-checkout',
    title: 'Check out equipment',
    parent: 'equipment',
    tree: { data: { job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } } } },
  },
  { slug: 'checkout-return', title: 'Return equipment', parent: 'equipment-checkout' },
];

describe('pagePlace (a draft page, as the runtime places a published one)', () => {
  it('gives the trail top first, with what each page reads, and every parent', () => {
    expect(pagePlace(PAGES, 'checkout-return')).toEqual({
      trail: [
        { slug: 'equipment', title: 'Equipment' },
        { slug: 'equipment-checkout', title: 'Check out equipment', context: ['jobId'] },
      ],
      parents: { 'equipment-checkout': 'equipment', 'checkout-return': 'equipment-checkout' },
    });
  });

  it('gives a top page no trail', () => {
    expect(pagePlace(PAGES, 'equipment').trail).toBeUndefined();
  });

  it('gives pages without parents nothing', () => {
    expect(pagePlace([{ slug: 'a', title: 'A' }], 'a')).toEqual({});
  });
});

describe('contextReads', () => {
  it('names the route-context fields a tree binds, once each', () => {
    expect(
      contextReads({
        data: { a: { input: { x: { bind: 'slot.jobId' }, y: { bind: 'slot.jobId.deep' } } } },
        root: { type: 'text', value: { bind: 'slot.recordId' } },
      }),
    ).toEqual(['jobId', 'recordId']);
    expect(contextReads(null)).toEqual([]);
  });
});
