import { PROTOCOL_VERSION } from '@adaptive/protocol';
import { describe, expect, it } from 'vitest';

import * as sdk from './index.ts';

describe('package entry point', () => {
  it('resolves @adaptive/protocol from source', () => {
    expect(sdk.SUPPORTED_PROTOCOL_VERSION).toBe(PROTOCOL_VERSION);
  });

  it('exports the public API', () => {
    expect(typeof sdk.createAdaptiveServer).toBe('function');
    expect(typeof sdk.jsonSchema).toBe('function');
    expect(new sdk.AdaptiveConfigError('x')).toBeInstanceOf(Error);
    expect(sdk.CSRF_HEADER).toBe('x-adaptive-request');
  });
});
