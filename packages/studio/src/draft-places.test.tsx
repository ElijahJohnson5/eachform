import { cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PreviewBreadcrumbs, draftPageUrl, placedPages, placedPath } from './draft-places.tsx';

afterEach(cleanup);

const PAGES = [
  { id: 'equipment', slug: 'equipment', title: 'Equipment', tree: {} },
  {
    id: 'checkout',
    slug: 'equipment-checkout',
    title: 'Check out equipment',
    parent: 'equipment',
    tree: { data: { job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } } } },
  },
  { id: 'panel', slug: 'job-panel', title: 'Panel', slot: 'job.details.main', tree: {} },
];

describe('draft pages in Studio previews (ADR-0039)', () => {
  it('names parents by slug and leaves out panels', () => {
    const placed = placedPages(PAGES);
    expect(placed.map((page) => [page.slug, page.parent])).toEqual([
      ['equipment', undefined],
      ['equipment-checkout', 'equipment'],
    ]);
    expect(placedPath(placed, 'equipment-checkout')).toEqual(['equipment', 'equipment-checkout']);
  });

  it('opens a draft page at its nested path, or its slug for an older pattern', () => {
    const path = ['equipment', 'equipment-checkout'];
    expect(draftPageUrl('/custom/{path}', path)).toBe('/custom/equipment/equipment-checkout');
    expect(draftPageUrl('/custom/{slug}', path)).toBe('/custom/equipment-checkout');
  });

  it('draws breadcrumbs that move the preview, carrying what each page reads', async () => {
    const go = vi.fn<(to: { slug: string; context: Record<string, unknown> }) => void>();
    render(
      <PreviewBreadcrumbs
        pages={placedPages([
          ...PAGES,
          { id: 'ret', slug: 'return', title: 'Return', parent: 'checkout', tree: {} },
        ])}
        slug="return"
        title="Return"
        context={{ jobId: 'job_1', recordId: 'r1' }}
        go={go}
      />,
    );
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeDefined();
    expect(screen.getByText('Return').getAttribute('aria-current')).toBe('page');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Check out equipment' }));
    expect(go).toHaveBeenCalledWith({ slug: 'equipment-checkout', context: { jobId: 'job_1' } });
  });
});
