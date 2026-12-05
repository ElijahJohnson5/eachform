import { describe, expect, it } from 'vitest';

import { compileCollection, validateBody } from './collection-schema.ts';
import { StorageError } from './errors.ts';

const tasks = compileCollection('tasks-feature', 'tasks', {
  version: 1,
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['title'],
    properties: {
      title: { type: 'string', maxLength: 120 },
      dueDate: { type: 'string', kind: 'date' },
      startsAt: { type: 'string', kind: 'dateTime' },
      estimate: { type: 'integer', kind: 'money', currency: 'USD', minimum: 0 },
      assignee: { type: 'string', kind: 'reference', entity: 'user', maxLength: 128 },
      visits: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { on: { type: 'string', kind: 'date' } },
        },
      },
    },
  },
  indexes: ['dueDate'],
  maxRecordBytes: 4096,
  maxRecordsPerTenant: 1000,
});

function details(body: unknown): readonly string[] {
  try {
    validateBody(tasks, body);
  } catch (error) {
    if (error instanceof StorageError) return error.details;
    throw error;
  }
  return [];
}

describe('record bodies with field kinds (ADR-0035)', () => {
  it('accepts fitting values', () => {
    expect(
      details({
        title: 'Replace filter',
        dueDate: '2026-02-28',
        startsAt: '2026-02-27T08:30:00.000Z',
        estimate: 12_550,
        assignee: 'user_7',
        visits: [{ on: '2026-03-01' }, {}],
      }),
    ).toEqual([]);
  });

  it('refuses dates and instants that are not, naming the path and never the value', () => {
    expect(details({ title: 'x', dueDate: '2026-02-30' })).toEqual([
      '/dueDate is not a calendar date (YYYY-MM-DD)',
    ]);
    expect(details({ title: 'x', startsAt: '2026-02-27T08:30:00+01:00' })).toEqual([
      '/startsAt is not a UTC instant (YYYY-MM-DDTHH:MM:SS.sssZ)',
    ]);
    expect(details({ title: 'x', visits: [{ on: 'soon' }] })).toEqual([
      '/visits/0/on is not a calendar date (YYYY-MM-DD)',
    ]);
  });

  it('keeps money integral through the record schema', () => {
    expect(details({ title: 'x', estimate: 12.5 }).length).toBeGreaterThan(0);
  });
});
