// The measures of an aggregate query over records (ADR-0036), for the synthetic page preview: a
// copy of `@eachform/protocol`'s `aggregateRecords` (its runtime entry carries Ajv, so the browser
// cannot import it). `aggregate.test.ts` pins this copy to the original on the same records.

import type { JsonObject } from './json.ts';
import { LIMITS } from './protocol.ts';
import type { Aggregate, AggregateValue, Measure, MeasureValue } from './protocol.ts';

type Key = string | number | boolean | null;
type Body = Readonly<Record<string, unknown>>;

const scalarKey = (value: unknown): Key =>
  typeof value === 'string' ||
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value))
    ? value
    : null;

/** Canonical JSON of a scalar (RFC 8785 and `JSON.stringify` agree on well-formed scalars). */
const canonical = (key: Exclude<Key, null>): string => JSON.stringify(key);

function matches(body: Body, where: Measure['where']): boolean {
  if (where === undefined) return true;
  return Object.entries(where).every(
    ([field, literal]) => Object.hasOwn(body, field) && body[field] === literal,
  );
}

function contribution(body: Body, measure: Measure): number | undefined {
  if (measure.op === 'count') return 1;
  const field = measure.field ?? '';
  const value = Object.hasOwn(body, field) ? body[field] : undefined;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function settled(total: number, integral: boolean): number | null {
  if (!Number.isFinite(total)) return null;
  if (integral && !Number.isSafeInteger(total)) return null;
  return total;
}

function compareGroups(
  a: { readonly key: Key; readonly value: number },
  b: { readonly key: Key; readonly value: number },
): number {
  if (a.value !== b.value) return b.value - a.value;
  if (a.key === null || b.key === null) return a.key === null ? (b.key === null ? 0 : 1) : -1;
  const x = canonical(a.key);
  const y = canonical(b.key);
  return x < y ? -1 : x > y ? 1 : 0;
}

function measureOf(measure: Measure, bodies: readonly Body[]): MeasureValue {
  let total = 0;
  let integral = true;
  const groups = new Map<string, { key: Key; value: number }>();
  for (const body of bodies) {
    if (!matches(body, measure.where)) continue;
    const amount = contribution(body, measure);
    if (amount === undefined) continue;
    total += amount;
    integral &&= Number.isInteger(amount);
    if (measure.groupBy === undefined) continue;
    const key = scalarKey(Object.hasOwn(body, measure.groupBy) ? body[measure.groupBy] : null);
    const id = key === null ? 'null' : canonical(key);
    const group = groups.get(id) ?? { key, value: 0 };
    group.value += amount;
    groups.set(id, group);
  }
  const value = settled(total, integral);
  if (measure.groupBy === undefined) return { value };
  const all = [...groups.values()];
  if (value === null || all.some((group) => settled(group.value, integral) === null)) {
    return { value: null, groups: [], otherGroups: 0, otherValue: 0 };
  }
  const sorted = all.toSorted(compareGroups);
  const top = measure.top ?? LIMITS.defaultGroupTop;
  const rest = sorted.slice(top);
  return {
    value,
    groups: sorted.slice(0, top).map(({ key, value: amount }) => ({ key, value: amount })),
    otherGroups: rest.length,
    otherValue: rest.reduce((sum, group) => sum + group.value, 0),
  };
}

/** The measures of `aggregate` over the bodies a query kept (`where` matched, readable). */
export function aggregateRecords(
  aggregate: Aggregate,
  bodies: Iterable<Body>,
  truncated: boolean,
): AggregateValue {
  const list = [...bodies];
  const measures: Record<string, MeasureValue> = {};
  for (const name of Object.keys(aggregate).toSorted()) {
    const measure = aggregate[name];
    if (measure !== undefined) measures[name] = measureOf(measure, list);
  }
  return { measures, truncated };
}

/** {@link aggregateRecords} as panel data (plain JSON). */
export function aggregateData(
  aggregate: Aggregate,
  bodies: Iterable<Body>,
  truncated: boolean,
): JsonObject {
  const { measures, truncated: stopped } = aggregateRecords(aggregate, bodies, truncated);
  const out: Record<string, JsonObject> = {};
  for (const [name, measure] of Object.entries(measures)) {
    out[name] =
      measure.groups === undefined
        ? { value: measure.value }
        : {
            value: measure.value,
            groups: measure.groups.map((group) => ({ key: group.key, value: group.value })),
            otherGroups: measure.otherGroups ?? 0,
            otherValue: measure.otherValue ?? 0,
          };
  }
  return { measures: out, truncated: stopped };
}
