import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { SchemaError, compileSchema } from './schema.ts';
import type { JsonSchemaObject } from './schema.ts';
import { convertZodSchema, isZodSchema } from './zod.ts';

function codes(warnings: readonly { code: string; path: string }[]): string[] {
  return warnings.map((warning) => `${warning.code} ${warning.path}`).toSorted();
}

describe('Zod 4 conversion', () => {
  it('detects Zod schemas structurally and leaves JSON Schema alone', () => {
    expect(isZodSchema(z.string())).toBe(true);
    expect(isZodSchema({ type: 'string' })).toBe(false);
    expect(isZodSchema({ _zod: {}, '~standard': { vendor: 'valibot' } })).toBe(false);
  });

  it('converts a plain object schema to 2020-12 without warnings', () => {
    const { schema, warnings } = convertZodSchema(
      z.object({ jobId: z.string().min(1).max(128), count: z.int().nonnegative().optional() }),
      'output',
    );
    expect(warnings).toEqual([]);
    expect(schema).toMatchObject({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      required: ['jobId'],
      additionalProperties: false,
      properties: { jobId: { type: 'string', minLength: 1, maxLength: 128 } },
    });
  });

  it('warns about refinements, transforms, non-JSON types and defaults', () => {
    const source = z.object({
      refined: z.string().refine((value) => value.length > 2),
      superRefined: z.string().superRefine(() => undefined),
      transformed: z.string().transform((value) => value.length),
      preprocessed: z.preprocess((value) => value, z.string()),
      date: z.date(),
      big: z.bigint().optional(),
      map: z.map(z.string(), z.string()),
      withDefault: z.number().default(3),
      withCatch: z.number().catch(1),
      fine: z.email(),
    });
    expect(codes(convertZodSchema(source, 'output').warnings)).toEqual([
      'default_not_applied /properties/withCatch',
      'default_not_applied /properties/withDefault',
      'non_json_type /properties/big',
      'non_json_type /properties/date',
      'non_json_type /properties/map',
      'refinement /properties/refined',
      'refinement /properties/superRefined',
      'transform /properties/preprocessed',
      'transform /properties/transformed',
    ]);
  });

  it('turns unrepresentable fields into a schema that matches nothing (fail closed)', () => {
    const compiled = compileSchema(z.object({ at: z.date() }), 'output', 'test');
    expect(compiled.check({ at: '2026-01-01T00:00:00Z' })).toBeDefined();
    expect(compiled.check({ at: {} })).toBeDefined();
  });

  it('uses Zod input mode for values the host receives', () => {
    const source = z.object({ value: z.string().transform((value) => value.length) });
    const input = convertZodSchema(source, 'input');
    expect(input.schema).toMatchObject({ properties: { value: { type: 'string' } } });
    const output = convertZodSchema(source, 'output');
    expect(output.schema).toMatchObject({ properties: { value: { not: {} } } });
  });
});

describe('compileSchema', () => {
  it('compiles raw JSON Schema and reports errors without values', () => {
    const compiled = compileSchema(
      {
        type: 'object',
        required: ['jobId'],
        properties: { jobId: { type: 'string', pattern: '^job_' } },
      },
      'input',
      'test',
    );
    expect(compiled.check({ jobId: 'job_1' })).toBeUndefined();
    const errors = compiled.check({ jobId: 'secret-value' }) ?? [];
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join(' ')).not.toContain('secret-value');
  });

  it('accepts Zod schemas and carries their warnings', () => {
    const compiled = compileSchema(z.object({ at: z.date() }), 'output', 'test');
    expect(compiled.warnings.map((warning) => warning.code)).toEqual(['non_json_type']);
  });

  it.each<JsonSchemaObject>([
    { $ref: 'https://example.com/schema.json' },
    { properties: { a: { $ref: 'other.json#/x' } } },
    { $schema: 'http://json-schema.org/draft-07/schema#' },
    { type: 'nonsense' },
    { minLength: 'three' },
    { pattern: '[' },
    { description: 'lone \ud800' },
    { nested: [{ fn: Symbol('x') }] },
  ])('rejects the unusable schema %j', (schema) => {
    expect(() => compileSchema(schema, 'input', 'test')).toThrow(SchemaError);
  });

  it('rejects non-object schemas', () => {
    expect(() => compileSchema(JSON.parse('true'), 'input', 'test')).toThrow(SchemaError);
    expect(() => compileSchema(JSON.parse('[]'), 'input', 'test')).toThrow(SchemaError);
  });

  it('allows local references and $defs', () => {
    const compiled = compileSchema(
      {
        $defs: { id: { type: 'string' } },
        type: 'object',
        properties: { id: { $ref: '#/$defs/id' } },
      },
      'input',
      'test',
    );
    expect(compiled.check({ id: 1 })).toBeDefined();
    expect(compiled.check({ id: 'x' })).toBeUndefined();
  });

  it('does not let two schemas with the same $id collide', () => {
    const a = compileSchema({ $id: 'https://host.example/a', type: 'string' }, 'input', 'a');
    const b = compileSchema({ $id: 'https://host.example/a', type: 'number' }, 'input', 'b');
    expect(a.check('x')).toBeUndefined();
    expect(b.check(1)).toBeUndefined();
  });
});
