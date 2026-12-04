import { PROTOCOL_VERSION } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { SUPPORTED_PROTOCOL_VERSION } from './index.ts';

describe('workspace wiring', () => {
  it('resolves @eachform/protocol from source', () => {
    expect(SUPPORTED_PROTOCOL_VERSION).toBe(PROTOCOL_VERSION);
  });
});
