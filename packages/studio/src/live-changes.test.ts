import { describe, expect, it } from 'vitest';

import { liveChanges, liveVersions } from './live-changes.ts';
import type { FeatureState } from './types.ts';

function feature(
  id: string,
  active: { digest: string; state: string } | null,
  request?: string,
): FeatureState {
  return {
    feature: id,
    active:
      active === null ? null : { artifactDigest: active.digest, state: active.state, version: '1' },
    offers: [],
    requests:
      request === undefined
        ? []
        : [
            {
              id: 'r1',
              kind: 'publish',
              state: request,
              version: '1',
              artifactDigest: 'd1',
              reason: null,
              nextStep: null,
            },
          ],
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

  it('names a feature again when its publication is switched on for the app', () => {
    const live = { digest: 'd1', state: 'enabled' };
    const deploying = liveVersions([feature('a', live, 'deploying')]);
    expect(liveChanges(deploying, liveVersions([feature('a', live, 'active')]))).toEqual(['a']);
  });

  it('names a turned-off feature again once the app runs without it (ADR-0042)', () => {
    const off = feature('a', { digest: 'd1', state: 'disabled' });
    const turning = liveVersions([
      { ...off, active: off.active && { ...off.active, settled: false } },
    ]);
    const settled = liveVersions([
      { ...off, active: off.active && { ...off.active, settled: true } },
    ]);
    expect(liveChanges(turning, settled)).toEqual(['a']);
    expect(liveChanges(settled, liveVersions([off]))).toEqual([]);
  });
});
