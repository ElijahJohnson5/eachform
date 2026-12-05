import type { CapabilityCatalog } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { fieldKindDocs, referableEntities } from './field-kind-docs.ts';
import { catalog } from './test-fixtures.ts';
import { catalogTools } from './tool-catalog.ts';

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the committed reference catalog
const reference = catalog as CapabilityCatalog;

describe('field kind docs for the model', () => {
  it('describe how to write each supported kind and what references may name', () => {
    expect(referableEntities(reference)).toEqual({ job: 'jobs.list', user: 'users.list' });
    expect(Object.keys(fieldKindDocs(['string', 'date', 'money', 'enum']))).toEqual([
      'date',
      'money',
      'enum',
    ]);
    const described = catalogTools(reference).describe('storage');
    const detail: unknown = JSON.parse(described ?? '');
    expect(detail).toMatchObject({
      fieldKinds: { date: expect.stringContaining('"kind": "date"') },
      referenceEntities: { user: 'users.list' },
      listSort: expect.stringContaining('"sort"'),
    });
  });
});
