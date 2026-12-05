// The base of a Studio conversation and the installation now, as the relay checks them (ADR-0025).
import { describe, expect, it } from 'vitest';

import { readBase, readInstalled } from './studio-authoring-base.ts';

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const conversation = '01980000-0000-7000-8000-0000000000aa';

const provider = {
  version: '1.0.0',
  artifactDigest: digest('a'),
  manifestDigest: digest('b'),
  installedAt: '2026-12-04T10:00:00Z',
  origin: { kind: 'provider' },
  plan: null,
  problem: null,
};
const studio = {
  ...provider,
  version: '1.1.0',
  origin: {
    kind: 'studio_draft',
    conversation,
    draftVersion: 2,
    planDigest: digest('c'),
    manifestDigest: digest('b'),
  },
  plan: { feature: { id: 'equipment-management' } },
};

describe('readBase', () => {
  it('reads a provider base and a Studio-published base with its plan or its problem', () => {
    expect(readBase(provider)).toEqual(provider);
    expect(readBase(studio)).toEqual(studio);
    const problem = { code: 'base_mismatch', message: 'Studio cannot refine revision 1.1.0.' };
    expect(readBase({ ...studio, plan: null, problem })).toMatchObject({ plan: null, problem });
    expect(readBase({ ...studio, installedAt: null })).toMatchObject({ installedAt: null });
  });

  it('refuses inconsistent or malformed bases', () => {
    // A provider base never carries a problem; it may carry the plan its offer did (ADR-0033).
    expect(readBase({ ...provider, plan: { feature: {} } })).toMatchObject({
      plan: { feature: {} },
    });
    expect(readBase({ ...provider, problem: { code: 'x', message: 'y' } })).toBeUndefined();
    // Both a plan and a problem, or a lineage manifest that is not the base's.
    expect(
      readBase({ ...studio, problem: { code: 'base_mismatch', message: 'No.' } }),
    ).toBeUndefined();
    expect(
      readBase({ ...studio, origin: { ...studio.origin, manifestDigest: digest('e') } }),
    ).toBeUndefined();
    expect(readBase({ ...studio, origin: { ...studio.origin, extra: 1 } })).toBeUndefined();
    expect(readBase({ ...studio, origin: { ...studio.origin, draftVersion: 0 } })).toBeUndefined();
    expect(readBase({ ...provider, origin: { kind: 'tenant' } })).toBeUndefined();
    expect(readBase({ ...provider, artifactDigest: 'sha256:x' })).toBeUndefined();
    expect(readBase({ ...provider, version: '' })).toBeUndefined();
    expect(readBase(null)).toBeUndefined();
  });
});

describe('readInstalled', () => {
  it('reads the installation now with how it came to be', () => {
    const installed = {
      artifactDigest: digest('d'),
      version: '1.2.0',
      origin: { kind: 'studio_draft', draftVersion: 1 },
      cause: 'published',
    };
    expect(readInstalled(installed)).toEqual(installed);
    expect(readInstalled(null)).toBeNull();
    expect(readInstalled({ ...installed, cause: 'magic' })).toBeUndefined();
    expect(readInstalled({ ...installed, origin: { kind: 'studio_draft' } })).toBeUndefined();
    expect(readInstalled({ artifactDigest: digest('d') })).toBeUndefined();
  });
});
