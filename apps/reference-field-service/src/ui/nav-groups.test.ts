import { describe, expect, it } from 'vitest';

import { isCurrent, navGroups } from './nav-groups.ts';

const pages = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ href: `/custom/p${i}`, label: `Page ${i}` }));

describe('the header navigation', () => {
  it('keeps a few feature pages beside Jobs', () => {
    expect(navGroups(pages(4))).toEqual({ inline: pages(4), more: [] });
    expect(navGroups([])).toEqual({ inline: [], more: [] });
  });

  it('puts the rest under More once there are many, in order', () => {
    const seven = pages(7);
    expect(navGroups(seven)).toEqual({ inline: seven.slice(0, 3), more: seven.slice(3) });
  });

  it('marks the page you are on, and pages under it', () => {
    expect(isCurrent('/jobs', '/jobs')).toBe(true);
    expect(isCurrent('/jobs', '/jobs/123')).toBe(true);
    expect(isCurrent('/custom/crew', '/custom/crew-workspace')).toBe(false);
  });
});
