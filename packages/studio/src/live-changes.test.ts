import { describe, expect, it } from 'vitest';

import { liveChanges, liveVersions } from './live-changes.ts';
import type { FeatureState } from './types.ts';

function feature(id: string, active: { digest: string; state: string } | null): FeatureState {
  return {
    feature: id,
    active:
      active === null ? null : { artifactDigest: active.digest, state: active.state, version: '1' },
    offers: [],
    requests: [],
    history: [],
  };
}

describe('what changed live between two looks', () => {
  it('is nothing on the first look or when nothing moved', () => {
    const now = liveVersions([feature('a', { digest: 'd1', state: 'enabled' })]);
    expect(liveChanges(null, now)).toEqual([]);
    expect(liveChanges(now, now)).toEqual([]);
  });

  it('names a feature that went live, was restored, turned off or removed', () => {
    const before = liveVersions([
      feature('new', null),
      feature('restored', { digest: 'd2', state: 'enabled' }),
      feature('off', { digest: 'd3', state: 'enabled' }),
      feature('gone', { digest: 'd4', state: 'enabled' }),
      feature('same', { digest: 'd5', state: 'enabled' }),
    ]);
    const after = liveVersions([
      feature('new', { digest: 'd1', state: 'enabled' }),
      feature('restored', { digest: 'd0', state: 'enabled' }),
      feature('off', { digest: 'd3', state: 'disabled' }),
      feature('same', { digest: 'd5', state: 'enabled' }),
      feature('fresh', null),
    ]);
    expect(liveChanges(before, after)).toEqual(['new', 'restored', 'off', 'gone']);
  });
});
