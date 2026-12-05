// The preview's copy of `aggregateRecords` (the browser cannot import `@eachform/protocol` at
// runtime) gives exactly the protocol's numbers, and the preview's data passes the panel checks.
import { DEFAULT_GROUP_TOP, aggregateRecords as protocolAggregate } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { aggregateData, aggregateRecords } from './aggregate.ts';
import { LIMITS } from './protocol.ts';
import type { Aggregate } from './protocol.ts';
import { aggregateResult } from './validate-summary.ts';

const RECORDS = [
  { status: 'open', region: 'north', quoteCents: 120_000, urgent: true, crew: 2 },
  { status: 'open', region: 'south', quoteCents: 300_000, urgent: false, crew: 3 },
  { status: 'done', region: 'north', quoteCents: 50_000, urgent: true, crew: 2 },
  { status: 'late', region: 'north', quoteCents: 0.5, crew: 10 },
  { region: 'east', quoteCents: 1, status: { nested: true } },
  { status: 'waiting', region: 'west', quoteCents: -7, urgent: false, crew: 2 },
  { status: 'open', region: 'west', quoteCents: Number.MAX_SAFE_INTEGER },
];

const AGGREGATES: readonly Aggregate[] = [
  {
    open: { op: 'count', where: { status: 'open' } },
    quoted: { op: 'sum', field: 'quoteCents', where: { status: 'open', urgent: true } },
    all: { op: 'count' },
    byStatus: { op: 'count', groupBy: 'status', top: 2 },
    byUrgent: { op: 'count', groupBy: 'urgent' },
    byCrew: { op: 'sum', field: 'crew', groupBy: 'crew', top: 12 },
    valueByRegion: { op: 'sum', field: 'quoteCents', groupBy: 'region' },
  },
  {
    huge: { op: 'sum', field: 'quoteCents' },
    hugeBy: { op: 'sum', field: 'quoteCents', groupBy: 'status' },
  },
];

describe('preview aggregates', () => {
  it.each(AGGREGATES.map((aggregate, index) => [index, aggregate] as const))(
    'match the protocol (aggregate %i), in any record order',
    (_index, aggregate) => {
      for (const records of [RECORDS, RECORDS.toReversed(), []]) {
        for (const truncated of [false, true]) {
          expect(aggregateRecords(aggregate, records, truncated)).toEqual(
            protocolAggregate(aggregate, records, truncated),
          );
        }
      }
    },
  );

  it('produce panel data the browser accepts', () => {
    for (const aggregate of AGGREGATES) {
      const data = aggregateData(aggregate, RECORDS, false);
      expect(aggregateResult(data, aggregate, '')).toEqual(data);
    }
  });

  it('use the protocol default top', () => {
    expect(LIMITS.defaultGroupTop).toBe(DEFAULT_GROUP_TOP);
  });
});
