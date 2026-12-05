import { describe, expect, it } from 'vitest';

import { baseText, revisionLabel } from './studio-base-text.ts';

describe('the base a Studio conversation refines', () => {
  it('names the version, its origin and the day it was installed', () => {
    expect(
      baseText('Equipment management', {
        version: '1.1.0',
        installedAt: '2026-12-04T11:02:03.123Z',
        origin: { kind: 'studio_draft', draftVersion: 2 },
      }),
    ).toBe('Refining Equipment management 1.1.0 (your Studio draft 2), installed Dec 4, 2026.');
    expect(
      baseText('Equipment management', {
        version: '1.0.0',
        installedAt: null,
        origin: { kind: 'provider' },
      }),
    ).toBe("Refining Equipment management 1.0.0 (your provider's revision).");
    expect(
      revisionLabel({ version: '1.2.0', origin: { kind: 'studio_draft', draftVersion: 1 } }),
    ).toBe('1.2.0 (your Studio draft 1)');
  });
});
