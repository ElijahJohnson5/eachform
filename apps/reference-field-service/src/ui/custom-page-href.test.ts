import { describe, expect, it } from 'vitest';

import { customPageHref } from './custom-page-href.ts';

describe('customPageHref (ADR-0039)', () => {
  it('nests a child page under its parent, with the route context as the query', () => {
    expect(customPageHref(['equipment', 'equipment-checkout'], { jobId: 'job_1' })).toBe(
      '/custom/equipment/equipment-checkout?jobId=job_1',
    );
    expect(customPageHref(['equipment'], {})).toBe('/custom/equipment');
  });

  it('encodes every segment and value', () => {
    expect(customPageHref(['a/b', '..'], { note: 'x&y=z', n: 2, ok: true })).toBe(
      '/custom/a%2Fb/..?note=x%26y%3Dz&n=2&ok=true',
    );
  });
});
