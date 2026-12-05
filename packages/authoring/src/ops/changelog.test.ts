import type { FeaturePlan, FieldSchema } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { changeLines } from './changelog.ts';
import { applySequence } from './sequence.ts';
import { batch, prng } from './test-generator.ts';
import { applied, contract, equipment, issues, lines, outOfService } from './test-support.ts';

/** The changelog line of adding an optional field with `schema` to Equipment. */
function kindLine(schema: FieldSchema): string {
  const result = applied(equipment, [
    { op: 'addField', collection: 'equipment', field: 'extra', label: 'Extra', schema },
  ]);
  return lines(result)[0] ?? '';
}

/** IDs and enum codes a plan has (page ids with hyphens, camelCase names, snake_case values). */
function codesOf(plan: FeaturePlan, into: Set<string>): void {
  for (const id of Object.keys(plan.pages)) if (id.includes('-')) into.add(id);
  for (const [name, collection] of Object.entries(plan.collections ?? {})) {
    if (/[a-z][A-Z]/.test(name)) into.add(name);
    for (const [field, schema] of Object.entries(collection?.record.properties ?? {})) {
      if (/[a-z][A-Z]/.test(field)) into.add(field);
      if (schema?.type !== 'string') continue;
      for (const value of schema.enum ?? []) if (value.includes('_')) into.add(value);
    }
  }
}

describe('changelog lines', () => {
  it('read like the experience plan’s examples', () => {
    const draft = applied(equipment, [
      { op: 'addPage', page: 'equipment-out-of-service', definition: outOfService },
    ]).plan;
    const result = applied(draft, [
      {
        op: 'addField',
        collection: 'equipment',
        field: 'assetTag',
        label: 'Serial / asset tag',
        schema: { type: 'string', minLength: 1, maxLength: 64 },
        required: true,
        showIn: [{ page: 'job-equipment', view: 'add' }],
      },
      {
        op: 'setFieldLabel',
        collection: 'equipment',
        field: 'serial',
        label: 'Serial / asset tag',
        in: { page: 'equipment-out-of-service', view: 'view' },
      },
      {
        op: 'setViewFields',
        page: 'equipment-out-of-service',
        view: 'view',
        fields: [
          { label: 'Name', value: { field: 'name' } },
          { label: 'Serial / asset tag', value: { field: 'serial' } },
          { label: 'Job', value: { field: 'jobId' } },
        ],
      },
    ]);
    expect(lines(result)).toEqual([
      'Added field “Serial / asset tag” (required text) to Equipment, shown on Add equipment',
      'Renamed “Serial” to “Serial / asset tag” on Out-of-service equipment',
      'Hid “Notes” on Out-of-service equipment',
    ]);
    expect(result.changelog.map((line) => line.op)).toEqual([0, 1, 2]);
  });

  it('describe field kinds in words', () => {
    expect(kindLine({ type: 'integer', minimum: 0 })).toContain('(optional whole number)');
    expect(kindLine({ type: 'boolean' })).toContain('(optional yes/no)');
    expect(kindLine({ type: 'string', enum: ['a'] })).toContain('(optional choice)');
    expect(kindLine({ type: 'number' })).toContain('(optional number)');
  });

  it.each([
    ['equipment', equipment],
    ['issues', issues],
  ] as const)(
    'never show IDs or enum codes (random batches of %s)',
    (_name, start: FeaturePlan) => {
      let checked = 0;
      for (let seed = 1; seed <= 120; seed += 1) {
        const ops = batch(prng(seed), start, 6);
        const sequence = applySequence(start, ops, { published: null });
        if (!sequence.ok) continue;
        const codes = new Set<string>();
        for (const state of sequence.states) codesOf(state, codes);
        ops.forEach((op, index) => {
          const before = sequence.states[index];
          const after = sequence.states[index + 1];
          if (!before || !after) return;
          for (const line of changeLines(op, before, after, contract)) {
            const leaks = [...codes].filter((code) => line.includes(code));
            expect({ line, leaks, markup: /[`{}]/.test(line) }).toEqual({
              line,
              leaks: [],
              markup: false,
            });
            checked += 1;
          }
        });
      }
      expect(checked).toBeGreaterThan(200);
    },
  );
});
