import { describe, expect, it } from 'vitest';

import type { JsonObject } from '../json-data.ts';
import { checkAdditive } from './compat.ts';

const V1: JsonObject = {
  type: 'object',
  additionalProperties: false,
  required: ['jobId'],
  properties: {
    jobId: { type: 'string', maxLength: 64 },
    photos: { type: 'boolean' },
  },
};

const V1_PROPERTIES: JsonObject = {
  jobId: { type: 'string', maxLength: 64 },
  photos: { type: 'boolean' },
};

function withProperties(properties: JsonObject, extra: JsonObject = {}): JsonObject {
  return { ...V1, ...extra, properties: { ...V1_PROPERTIES, ...properties } };
}

describe('checkAdditive (local draft check)', () => {
  it('accepts the same schema and new optional properties', () => {
    expect(checkAdditive(V1, V1)).toBeUndefined();
    expect(checkAdditive(V1, withProperties({ wiring: { type: 'boolean' } }))).toBeUndefined();
    expect(
      checkAdditive(V1, { ...V1, title: 'Inspection', description: 'changed' }),
    ).toBeUndefined();
  });

  it('rejects removals, type changes and new required entries', () => {
    const { photos: _removed, ...rest } = V1_PROPERTIES;
    expect(checkAdditive(V1, { ...V1, properties: rest })).toMatch(/photos was removed/);
    expect(checkAdditive(V1, withProperties({ photos: { type: 'integer' } }))).toMatch(
      /photos changed/,
    );
    expect(checkAdditive(V1, withProperties({ jobId: { type: 'string', maxLength: 32 } }))).toMatch(
      /jobId changed/,
    );
    expect(
      checkAdditive(
        V1,
        withProperties({ wiring: { type: 'boolean' } }, { required: ['jobId', 'wiring'] }),
      ),
    ).toMatch(/required/);
    expect(checkAdditive(V1, { ...V1, additionalProperties: true })).toMatch(
      /additionalProperties/,
    );
    expect(checkAdditive(V1, { ...V1, minProperties: 1 })).toMatch(/minProperties/);
  });

  it('ignores member order', () => {
    const reordered: JsonObject = {
      properties: { photos: { type: 'boolean' }, jobId: { maxLength: 64, type: 'string' } },
      required: ['jobId'],
      additionalProperties: false,
      type: 'object',
    };
    expect(checkAdditive(V1, reordered)).toBeUndefined();
  });
});
