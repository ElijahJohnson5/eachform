// Item 11 / F10: write a JSON Schema once and get its TypeScript type from it. These are
// type-level assertions (checked by `tsc -b`), plus a check that validation is unchanged.
import { describe, expect, expectTypeOf, it } from 'vitest';

import { compileSchema, jsonSchema } from './schema.ts';
import type { InferValue } from './schema.ts';

const ID = { type: 'string', minLength: 1, maxLength: 128 } as const;

const JobView = jsonSchema({
  type: 'object',
  additionalProperties: false,
  required: ['id', 'kind', 'valueCents', 'tags', 'approval'],
  properties: {
    id: ID,
    kind: { enum: ['commercial', 'standard'] },
    valueCents: { type: 'integer', minimum: 0 },
    note: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    approval: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          required: ['by'],
          properties: { by: ID, final: { const: true } },
        },
      ],
    },
    nullableCount: { type: ['integer', 'null'] },
    opaque: { $ref: '#/$defs/x' },
  },
});

describe('jsonSchema type inference', () => {
  it('infers the value type from the schema literal', () => {
    expectTypeOf<InferValue<typeof JobView>>().toEqualTypeOf<{
      id: string;
      kind: 'commercial' | 'standard';
      valueCents: number;
      tags: string[];
      approval: null | { by: string; final?: true };
      note?: string;
      nullableCount?: number | null;
      opaque?: unknown;
    }>();
  });

  it('keeps an explicit type argument as it is', () => {
    const tagged = jsonSchema<{ jobId: string }>({ type: 'object' });
    expectTypeOf<InferValue<typeof tagged>>().toEqualTypeOf<{ jobId: string }>();
  });

  it('returns the schema unchanged, so validation is exactly the schema', () => {
    const schema = jsonSchema({ type: 'object', required: ['n'], properties: { n: ID } });
    const compiled = compileSchema(schema, 'input', 'test');
    expect(compiled.check({ n: 'x' })).toBeUndefined();
    expect(compiled.check({ n: '' })).toBeDefined();
    expect(compiled.check({})).toBeDefined();
  });
});
