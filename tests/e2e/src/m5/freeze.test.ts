// The M5′ freeze measures the frozen parts by content: the same tree gives the same digests, and
// a changed part is named.
import { describe, expect, it } from 'vitest';

import { changedParts, FROZEN_PARTS, partDigests } from './freeze.ts';

describe('M5′ freeze', () => {
  it('measures every frozen part the same way twice', async () => {
    const first = await partDigests();
    const second = await partDigests();
    expect(Object.keys(first).toSorted()).toEqual(Object.keys(FROZEN_PARTS).toSorted());
    for (const digest of Object.values(first)) expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(changedParts(first, second)).toEqual([]);
  });

  it('names the parts whose digest moved', () => {
    const before = { host: 'a', engine: 'b', sdks: 'c', platform: 'd' };
    expect(changedParts(before, { ...before, engine: 'x', platform: 'y' })).toEqual([
      'engine',
      'platform',
    ]);
  });
});
