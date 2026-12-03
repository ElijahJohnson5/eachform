import { describe, expect, it } from 'vitest';

import { PROTOCOL_VERSION } from './index.ts';

describe('protocol', () => {
  it('exposes protocol major version 1', () => {
    expect(PROTOCOL_VERSION).toBe(1);
  });
});
