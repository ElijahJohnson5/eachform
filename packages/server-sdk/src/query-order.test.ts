import type { CollectionDefinition } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { recordComparator, recordOrder } from './query-order.ts';

const tasks: CollectionDefinition = {
  version: 1,
  record: {
    type: 'object',
    additionalProperties: false,
    properties: {
      dueDate: { type: 'string', kind: 'date' },
      priority: { type: 'string', enum: ['low', 'normal', 'high'] },
      estimate: { type: 'integer', kind: 'money', currency: 'USD' },
    },
  },
  indexes: [],
  maxRecordBytes: 4096,
  maxRecordsPerTenant: 1000,
};

const record = (id: string, createdAt: string, body: Record<string, unknown>) => ({
  id,
  createdAt,
  body,
});

const rows = [
  record('a', '2026-01-01T00:00:00.000Z', { dueDate: '2026-03-01', priority: 'high' }),
  record('b', '2026-01-02T00:00:00.000Z', { priority: 'low', estimate: 500 }),
  record('c', '2026-01-03T00:00:00.000Z', { dueDate: '2026-01-15', estimate: 1200 }),
  record('d', '2026-01-04T00:00:00.000Z', { dueDate: '2026-03-01', priority: 'normal' }),
];

const ids = (order: Parameters<typeof recordComparator>[0]): string[] =>
  rows.toSorted(recordComparator(order)).map((row) => row.id);

describe('recordComparator', () => {
  it('keeps creation order without an order', () => {
    expect(ids(undefined)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('orders dates either way, missing values last, ties by creation', () => {
    expect(ids(recordOrder({ field: 'dueDate' }, tasks))).toEqual(['c', 'a', 'd', 'b']);
    expect(ids(recordOrder({ field: 'dueDate', direction: 'desc' }, tasks))).toEqual([
      'a',
      'd',
      'c',
      'b',
    ]);
  });

  it('orders a choice by its declared order, not alphabetically', () => {
    const order = recordOrder({ field: 'priority', direction: 'desc' }, tasks);
    expect(order.choices).toEqual(['low', 'normal', 'high']);
    expect(ids(order)).toEqual(['a', 'd', 'b', 'c']);
  });

  it('orders money as integers', () => {
    expect(ids(recordOrder({ field: 'estimate' }, tasks))).toEqual(['b', 'c', 'a', 'd']);
  });

  it('reads own body members only', () => {
    const inherited = record(
      'e',
      '2026-01-05T00:00:00.000Z',
      Object.create({ dueDate: '1999-01-01' }),
    );
    expect(
      [...rows, inherited].toSorted(recordComparator(recordOrder({ field: 'dueDate' }, tasks)))[0]
        ?.id,
    ).toBe('c');
  });
});
