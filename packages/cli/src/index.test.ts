import { describe, expect, it } from 'vitest';

import { versionBanner } from './index.ts';

describe('versionBanner', () => {
  it('includes the protocol version', () => {
    expect(versionBanner('0.0.0')).toBe('eachform 0.0.0 (protocol 1)');
  });
});
