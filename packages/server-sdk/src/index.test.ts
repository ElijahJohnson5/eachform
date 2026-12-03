import { PROTOCOL_VERSION } from '@adaptive/protocol';
import { describe, expect, it } from 'vitest';

import { SUPPORTED_PROTOCOL_VERSION } from './index.ts';

describe('workspace wiring', () => {
  it('resolves @adaptive/protocol from source', () => {
    expect(SUPPORTED_PROTOCOL_VERSION).toBe(PROTOCOL_VERSION);
  });
});
