import { describe, expect, it } from 'vitest';

import { baseText, revisionLabel } from './base-text.ts';

describe('the live version a Studio conversation starts from', () => {
  it('names the version, its origin and the day it went live', () => {
    expect(
      baseText(
        {
          version: '1.1.0',
          installedAt: '2026-12-04T11:02:03.123Z',
          origin: { kind: 'studio_draft', draftVersion: 2 },
        },
        'FieldOps',
      ),
    ).toBe(
      'Changes start from the live version, 1.1.0, from your Studio draft 2 (live since Dec 4, 2026).',
    );
    expect(
      baseText({ version: '1.0.0', installedAt: null, origin: { kind: 'provider' } }, 'FieldOps'),
    ).toBe('Changes start from the live version, 1.0.0 from FieldOps.');
    expect(
      revisionLabel({ version: '1.2.0', origin: { kind: 'studio_draft', draftVersion: 1 } }, 'X'),
    ).toBe('1.2.0, from your Studio draft 1');
  });
});
