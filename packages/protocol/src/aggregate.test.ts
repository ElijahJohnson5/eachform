import { describe, expect, it } from 'vitest';

import { aggregateRecords } from './aggregate.ts';
import { checkAggregateResult } from './semantic-summary.ts';

const jobs = [
  { status: 'open', region: 'north', quoteCents: 120_000 },
  { status: 'open', region: 'south', quoteCents: 300_000 },
  { status: 'done', region: 'north', quoteCents: 50_000 },
  { status: 'late', region: 'north' },
  { region: 'east', quoteCents: 1 },
];

const aggregate = {
  open: { op: 'count', where: { status: 'open' } },
  quoted: { op: 'sum', field: 'quoteCents', where: { status: 'open' } },
  all: { op: 'count' },
  byStatus: { op: 'count', groupBy: 'status', top: 2 },
  valueByRegion: { op: 'sum', field: 'quoteCents', groupBy: 'region' },
} as const;

describe('aggregateRecords', () => {
  it('counts and sums the records matching each measure', () => {
    const result = aggregateRecords(aggregate, jobs, false);
    expect(result.measures['open']).toEqual({ value: 2 });
    expect(result.measures['quoted']).toEqual({ value: 420_000 });
    expect(result.measures['all']).toEqual({ value: 5 });
    expect(result.truncated).toBe(false);
  });

  it('groups by value, larger first, then key, a missing value last, the rest together', () => {
    const result = aggregateRecords(aggregate, jobs, true);
    // open 2, then done/late/null 1 each: done < late by key, null last.
    expect(result.measures['byStatus']).toEqual({
      value: 5,
      groups: [
        { key: 'open', value: 2 },
        { key: 'done', value: 1 },
      ],
      otherGroups: 2,
      otherValue: 2,
    });
    expect(result.measures['valueByRegion']).toEqual({
      value: 470_001,
      groups: [
        { key: 'south', value: 300_000 },
        { key: 'north', value: 170_000 },
        { key: 'east', value: 1 },
      ],
      otherGroups: 0,
      otherValue: 0,
    });
    expect(result.truncated).toBe(true);
  });

  it('gives null rather than an inexact sum', () => {
    const huge = [{ n: Number.MAX_SAFE_INTEGER }, { n: 2 }];
    const result = aggregateRecords(
      { total: { op: 'sum', field: 'n' }, by: { op: 'sum', field: 'n', groupBy: 'k' } },
      huge,
      false,
    );
    expect(result.measures['total']).toEqual({ value: null });
    expect(result.measures['by']).toEqual({
      value: null,
      groups: [],
      otherGroups: 0,
      otherValue: 0,
    });
  });

  it('is a valid aggregate result for its query, empty or not', () => {
    for (const bodies of [jobs, []]) {
      const result = aggregateRecords(aggregate, bodies, false);
      expect(() => checkAggregateResult(aggregate, result, 'data.summary')).not.toThrow();
    }
  });

  it('does not depend on record order', () => {
    const forward = aggregateRecords(aggregate, jobs, false);
    const backward = aggregateRecords(aggregate, jobs.toReversed(), false);
    expect(backward).toEqual(forward);
  });
});
