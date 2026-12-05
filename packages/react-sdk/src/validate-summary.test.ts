// The browser's checks of aggregate queries, `summary` nodes and aggregate values (ADR-0036).
// The shared fixtures (`conformance.test.ts`) cover the protocol's own cases; these pin the
// browser's codes and the panel-data rules.
import { describe, expect, it } from 'vitest';

import { panel } from './test-fixtures.ts';
import { validatePanel, validateTree } from './validate.ts';

const AGGREGATE = {
  open: { op: 'count', where: { status: 'open' } },
  byStatus: { op: 'count', groupBy: 'status', top: 2 },
};

const tree = (root: unknown, query: unknown = { collection: 'jobs', aggregate: AGGREGATE }) => ({
  protocol: 1,
  data: {
    glance: { query },
    jobs: { query: { collection: 'jobs', limit: 5 } },
  },
  root,
});

const SUMMARY = {
  type: 'summary',
  source: 'glance',
  tiles: [{ measure: 'open', label: 'Open' }],
  groups: [{ measure: 'byStatus', label: 'By status' }],
};

const failure = (value: unknown): { code: string; path: string } | null => {
  const result = validateTree(value);
  return result.ok ? null : { code: result.code, path: result.path };
};

describe('summary trees', () => {
  it('accepts a summary of an aggregate query', () => {
    expect(failure(tree(SUMMARY))).toBeNull();
  });

  it('refuses a summary whose source is a plain query or undeclared', () => {
    expect(failure(tree({ ...SUMMARY, source: 'jobs' }))).toEqual({
      code: 'bad_bind',
      path: '/root/source',
    });
    expect(failure(tree({ ...SUMMARY, source: 'other' }))?.code).toBe('undeclared_data');
  });

  it('refuses a measure the source does not have, or shown twice', () => {
    const missing = { ...SUMMARY, tiles: [{ measure: 'closed', label: 'Closed' }] };
    expect(failure(tree(missing))?.code).toBe('undeclared_data');
    const twice = {
      type: 'stack',
      children: [SUMMARY, { ...SUMMARY, groups: undefined }],
    };
    expect(failure(tree(twice))).toEqual({
      code: 'duplicate_id',
      path: '/root/children/1/tiles/0/measure',
    });
  });

  it('keeps tiles ungrouped and groups grouped', () => {
    const swapped = { ...SUMMARY, tiles: [{ measure: 'byStatus', label: 'x' }], groups: undefined };
    expect(failure(tree(swapped))?.code).toBe('bad_type');
  });

  it('allows money only on a sum, with a currency', () => {
    const query = {
      collection: 'jobs',
      aggregate: { ...AGGREGATE, quoted: { op: 'sum', field: 'quoteCents' } },
    };
    const money = (tile: object) => tree({ ...SUMMARY, tiles: [tile] }, query);
    expect(
      failure(money({ measure: 'quoted', label: 'Q', format: 'money', currency: 'USD' })),
    ).toBeNull();
    expect(failure(money({ measure: 'quoted', label: 'Q', format: 'money' }))?.code).toBe(
      'missing_field',
    );
    expect(failure(money({ measure: 'quoted', label: 'Q', currency: 'USD' }))?.code).toBe(
      'missing_field',
    );
    expect(
      failure(money({ measure: 'open', label: 'Q', format: 'money', currency: 'USD' }))?.code,
    ).toBe('bad_enum');
    expect(
      failure(money({ measure: 'quoted', label: 'Q', format: 'money', currency: 'usd' }))?.code,
    ).toBe('bad_string');
  });

  it('refuses summaries in forms and list items, and empty ones', () => {
    const inList = {
      type: 'list',
      items: { bind: 'data.jobs.items' },
      item: SUMMARY,
    };
    expect(failure(tree(inList))?.code).toBe('bad_scope');
    expect(failure(tree({ type: 'summary', source: 'glance' }))?.code).toBe('missing_field');
  });

  it('checks measures: sums name a field, counts do not, top needs groupBy, no limit', () => {
    const query = (aggregate: object, extra: object = {}) =>
      tree(SUMMARY, { collection: 'jobs', aggregate: { ...AGGREGATE, ...aggregate }, ...extra });
    expect(failure(query({ s: { op: 'sum' } }))?.code).toBe('missing_field');
    expect(failure(query({ c: { op: 'count', field: 'x' } }))?.code).toBe('unknown_key');
    expect(failure(query({ t: { op: 'count', top: 3 } }))?.code).toBe('unknown_key');
    expect(failure(query({ g: { op: 'count', groupBy: 'x', top: 13 } }))?.code).toBe('bad_number');
    expect(failure(query({ w: { op: 'count', where: {} } }))?.code).toBe('bad_type');
    expect(failure(query({ n: { op: 'count', where: { a: null } } }))?.code).toBe('bad_type');
    expect(failure(query({}, { limit: 5 }))?.code).toBe('unknown_key');
    expect(failure(tree(SUMMARY, { collection: 'jobs', aggregate: {} }))?.code).toBe('bad_type');
  });
});

const check = (glance: unknown): ReturnType<typeof validatePanel> =>
  validatePanel(
    panel({ tree: tree(SUMMARY), data: { glance, jobs: { items: [], truncated: false } } }),
  );

describe('aggregate panel data', () => {
  const valid = {
    measures: {
      open: { value: 3 },
      byStatus: {
        value: 5,
        groups: [
          { key: 'open', value: 3 },
          { key: null, value: 1 },
        ],
        otherGroups: 1,
        otherValue: 1,
      },
    },
    truncated: false,
  };
  it('accepts exactly the query measures', () => {
    expect(check(valid).ok).toBe(true);
  });

  it.each([
    ['a list result', { items: [], truncated: false }],
    ['a missing measure', { ...valid, measures: { open: { value: 3 } } }],
    ['an extra measure', { ...valid, measures: { ...valid.measures, more: { value: 1 } } }],
    [
      'groups past top',
      {
        ...valid,
        measures: {
          ...valid.measures,
          byStatus: {
            value: 3,
            groups: [
              { key: 'a', value: 1 },
              { key: 'b', value: 1 },
              { key: 'c', value: 1 },
            ],
            otherGroups: 0,
            otherValue: 0,
          },
        },
      },
    ],
    [
      'a repeated key',
      {
        ...valid,
        measures: {
          ...valid.measures,
          byStatus: {
            value: 2,
            groups: [
              { key: 'a', value: 1 },
              { key: 'a', value: 1 },
            ],
            otherGroups: 0,
            otherValue: 0,
          },
        },
      },
    ],
    [
      'groups on an ungrouped measure',
      {
        ...valid,
        measures: { ...valid.measures, open: { value: 3, groups: [] } },
      },
    ],
    ['a non-number value', { ...valid, measures: { ...valid.measures, open: { value: '3' } } }],
    ['no truncated flag', { measures: valid.measures }],
  ])('refuses %s', (_name, glance) => {
    expect(check(glance).ok).toBe(false);
  });
});
