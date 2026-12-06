import { describe, expect, it } from 'vitest';

import { featureStatus, isPending, switchAction } from './status.ts';
import type { StatusWords } from './status.ts';
import {
  defaultsSentence,
  placesPhrase,
  turnedOffLine,
  turnOffWords,
  turnOnWords,
} from './turn-off-words.ts';
import type { FeaturePlace, FeatureState } from './types.ts';

const publisher: StatusWords = { provider: 'FieldOps', canPublish: true };
const author: StatusWords = { provider: 'FieldOps', canPublish: false };
const DIGEST = `sha256:${'c'.repeat(64)}`;
const PLACES: readonly FeaturePlace[] = [
  { kind: 'region', label: 'The job page' },
  { kind: 'menu', label: 'The main menu' },
];

const own = (active: Partial<NonNullable<FeatureState['active']>> = {}): FeatureState => ({
  feature: 'studio-tenant-01980000000070008000000000000abc',
  name: 'Equipment',
  owner: 'tenant',
  origin: 'tenant',
  active: { version: '1.2.0', artifactDigest: DIGEST, state: 'enabled', ...active },
  offers: [],
  requests: [],
  history: [],
});

const off = (by: 'tenant' | 'provider', more: Partial<NonNullable<FeatureState['active']>> = {}) =>
  own({ state: 'disabled', turnedOff: { by, at: '2026-12-06T09:30:00Z' }, settled: true, ...more });

describe('what turning a feature off says (ADR-0043)', () => {
  it('names where the team stops seeing it and which defaults come back', () => {
    const words = turnOffWords('Equipment', PLACES, 'FieldOps');
    expect(words.title).toBe('Turn off Equipment for your team?');
    expect(words.body).toEqual([
      'Your team stops seeing Equipment on the job page and in the main menu.',
      'The job page goes back to FieldOps’s layout, and the main menu to FieldOps’s menu.',
    ]);
    expect(words.kept).toBe('Its records are kept; turning it on again brings everything back.');
    expect(words.confirm).toBe('Turn off for your team');
  });

  it('names pages and panels, and says less when it knows less', () => {
    expect(
      placesPhrase([
        { kind: 'panel', label: 'The job page' },
        { kind: 'pages', titles: ['Equipment', 'Equipment item'] },
      ]),
    ).toBe('on the job page and on its pages “Equipment” and “Equipment item”');
    expect(placesPhrase([{ kind: 'panel', label: null }])).toBeNull();
    expect(defaultsSentence([{ kind: 'panel', label: 'The job page' }], 'FieldOps')).toBeNull();
    expect(turnOffWords('Equipment', undefined, 'FieldOps').body).toEqual([
      'Your team stops seeing Equipment.',
    ]);
  });

  it('turns on again without review, naming the version', () => {
    const words = turnOnWords('Equipment', '1.2.0', PLACES);
    expect(words.title).toBe('Turn Equipment on again?');
    expect(words.body).toEqual([
      'Your team sees Equipment again on the job page and in the main menu.',
    ]);
    expect(words.hint).toContain('version 1.2.0, which your organization already published');
    expect(words.confirm).toBe('Turn on again');
  });
});

describe('who turned it off, on its row', () => {
  it('names you, another admin or the provider, and the day', () => {
    const day = 'Dec 6, 2026';
    expect(turnedOffLine({ by: 'tenant', at: 'x', you: true }, 'FieldOps', day)).toBe(
      'Turned off by you on Dec 6, 2026',
    );
    expect(turnedOffLine({ by: 'tenant', at: 'x', you: false }, 'FieldOps', day)).toBe(
      'Turned off by an admin of your organization on Dec 6, 2026',
    );
    expect(turnedOffLine({ by: 'provider', at: null }, 'FieldOps', null)).toBe(
      'Turned off by FieldOps',
    );
  });
});

describe('the off status and who may switch', () => {
  it('says who turned it off and when, and that records are kept', () => {
    expect(featureStatus(off('tenant'), publisher)).toMatchObject({
      kind: 'off',
      label: 'Off',
      sentence:
        'An admin of your organization turned this off for your team on Dec 6, 2026. Its records are kept.',
    });
    const mine = off('tenant', {
      turnedOff: { by: 'tenant', at: '2026-12-06T09:30:00Z', you: true },
    });
    expect(featureStatus(mine, publisher).sentence).toMatch(/^You turned this off/);
    expect(featureStatus(off('provider'), publisher)).toMatchObject({
      kind: 'off',
      sentence:
        'FieldOps turned this off for your organization on Dec 6, 2026. Only they can turn it on again.',
    });
  });

  it('is turning off, or on, until the app catches up', () => {
    const turning = off('tenant', { settled: false });
    expect(featureStatus(turning, publisher)).toMatchObject({
      label: 'Turning off',
      tone: 'progress',
    });
    expect(
      isPending({ ...turning, switches: [{ state: 'disabled', by: 'tenant', at: 'x' }] }),
    ).toBe(true);
    const back = {
      ...own({ settled: false }),
      switches: [{ state: 'enabled' as const, by: 'tenant' as const, at: 'x' }],
    };
    expect(featureStatus(back, publisher)).toMatchObject({ label: 'Turning on' });
    // A provider feature the app hasn't caught up with isn't "turning on".
    expect(featureStatus(own({ settled: false }), publisher)).toMatchObject({ kind: 'live' });
  });

  it('lets an admin switch only the organization’s own features, and only back what it turned off', () => {
    expect(switchAction(own(), publisher)).toBe('turn-off');
    expect(switchAction(off('tenant'), publisher)).toBe('turn-on');
    expect(switchAction(off('provider'), publisher)).toBeNull();
    expect(switchAction(own(), author)).toBeNull();
    expect(switchAction({ ...own(), owner: 'provider' }, publisher)).toBeNull();
    expect(switchAction({ ...own(), active: null }, publisher)).toBeNull();
    const publishing: FeatureState = {
      ...own(),
      requests: [
        {
          id: '01980000-0000-7000-8000-0000000000a1',
          kind: 'publish',
          state: 'deploying',
          version: '1.3.0',
          artifactDigest: DIGEST,
          reason: null,
          nextStep: null,
        },
      ],
    };
    expect(switchAction(publishing, publisher)).toBeNull();
  });
});
