import { PROTOCOL_VERSION } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import {
  DefaultSummary,
  SUMMARY_EMPTY,
  SUMMARY_TRUNCATED_NOTE,
  SUPPORTED_PROTOCOL_VERSION,
  defaultComponents,
} from './index.ts';

describe('workspace wiring', () => {
  it('resolves @eachform/protocol from source', () => {
    expect(SUPPORTED_PROTOCOL_VERSION).toBe(PROTOCOL_VERSION);
  });

  it('exports the default summary and its copy for host adapters', () => {
    expect(defaultComponents.Summary).toBe(DefaultSummary);
    expect(SUMMARY_EMPTY).toBe('No records yet');
    expect(SUMMARY_TRUNCATED_NOTE).toContain('minimums');
  });
});
