import { describe, expect, it } from 'vitest';

import { draftStep, following } from './studio-draft-build.ts';
import type { DraftBuildState } from './studio-draft-build.ts';

const offer = '01980000-0000-7000-8000-0000000000cc';
const build = (over: Partial<DraftBuildState>): DraftBuildState => ({
  draftVersion: 2,
  state: 'ready',
  offer,
  reason: null,
  publication: null,
  ...over,
});

describe('the next step for a Studio draft', () => {
  it('builds a draft that has no build, or only one of an earlier draft', () => {
    expect(draftStep(2, [])).toEqual({ kind: 'build', again: false, reason: null });
    expect(draftStep(3, [build({})])).toEqual({ kind: 'build', again: false, reason: null });
  });

  it('shows a failed build with its reason and builds again', () => {
    expect(draftStep(2, [build({ state: 'failed', offer: null, reason: 'It failed.' })])).toEqual({
      kind: 'build',
      again: true,
      reason: 'It failed.',
    });
  });

  it('follows a build, then reviews it, then follows the request until it ends', () => {
    const building = draftStep(2, [build({ state: 'building', offer: null })]);
    expect(building).toEqual({ kind: 'building' });
    expect(following(building)).toBe(true);
    expect(draftStep(2, [build({})])).toEqual({ kind: 'review', offer });
    const waiting = draftStep(2, [build({ publication: { state: 'awaiting_approval' } })]);
    expect(waiting).toEqual({ kind: 'requested', state: 'awaiting_approval' });
    expect(following(waiting)).toBe(true);
    const active = draftStep(2, [build({ publication: { state: 'active' } })]);
    expect(following(active)).toBe(false);
    // A guard rollout the app has not finished (ADR-0026) can still become active.
    expect(following(draftStep(2, [build({ publication: { state: 'blocked' } })]))).toBe(true);
    // A stale or refused request may be reviewed and requested again.
    expect(draftStep(2, [build({ publication: { state: 'stale' } })])).toEqual({
      kind: 'review',
      offer,
    });
  });
});
