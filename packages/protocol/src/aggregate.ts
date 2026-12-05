// The measures of an aggregate query (ADR-0036) over records already filtered by the query's
// `where` and the viewer's access: pure, so the host SDK (live data) and the React SDK's preview
// (synthetic data) compute exactly the same numbers from the same records.

import { canonicalize } from './canonical.ts';
import type { Aggregate, Measure } from './generated/types.ts';
import { DEFAULT_GROUP_TOP } from './semantic-summary.ts';

/** One group of a grouped measure: an indexed field's value (null when missing) and its number. */
export type AggregateGroup = {
  readonly key: string | number | boolean | null;
  readonly value: number;
};

/** What one measure binds to. */
export type MeasureResult = {
  /** The total; `null` when a sum is not a safe number. */
  readonly value: number | null;
  /** Grouped measures: the largest `top` groups, larger value first, then smaller key. */
  readonly groups?: readonly AggregateGroup[];
  /** Grouped measures: how many groups did not make the top. */
  readonly otherGroups?: number;
  /** Grouped measures: their total. */
  readonly otherValue?: number;
};

/** What an aggregate query's data key binds to. */
export type AggregateResult = {
  readonly measures: Readonly<Record<string, MeasureResult>>;
  /** The scan stopped before every matching record was seen: every number is a lower bound. */
  readonly truncated: boolean;
};

type Body = Readonly<Record<string, unknown>>;
type Key = AggregateGroup['key'];

const scalarKey = (value: unknown): Key =>
  typeof value === 'string' ||
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value))
    ? value
    : null;

/** Whether `body` has every field of `where` equal (strictly) to its literal. */
function matches(body: Body, where: Measure['where']): boolean {
  if (where === undefined) return true;
  return Object.entries(where).every(
    ([field, literal]) => Object.hasOwn(body, field) && body[field] === literal,
  );
}

/** A record's contribution: 1 for a count, the field's number for a sum (else nothing). */
function contribution(body: Body, measure: Measure): number | undefined {
  if (measure.op === 'count') return 1;
  const field = measure.field ?? '';
  const value = Object.hasOwn(body, field) ? body[field] : undefined;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A total as the result shows it: integers only while exact, any sum only while finite. */
function settled(total: number, integral: boolean): number | null {
  if (!Number.isFinite(total)) return null;
  if (integral && !Number.isSafeInteger(total)) return null;
  return total;
}

/** Larger value first, then the smaller key (by canonical JSON), a missing value (null) last. */
function compareGroups(a: AggregateGroup, b: AggregateGroup): number {
  if (a.value !== b.value) return b.value - a.value;
  if (a.key === null || b.key === null) return a.key === null ? (b.key === null ? 0 : 1) : -1;
  const x = canonicalize(a.key);
  const y = canonicalize(b.key);
  return x < y ? -1 : x > y ? 1 : 0;
}

function measureOf(measure: Measure, bodies: readonly Body[]): MeasureResult {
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
    const id = key === null ? 'null' : canonicalize(key);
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
  const top = measure.top ?? DEFAULT_GROUP_TOP;
  const rest = sorted.slice(top);
  return {
    value,
    groups: sorted.slice(0, top).map(({ key, value: amount }) => ({ key, value: amount })),
    otherGroups: rest.length,
    otherValue: rest.reduce((sum, group) => sum + group.value, 0),
  };
}

/**
 * The measures of `aggregate` over `bodies`: the record bodies the query kept (its `where`
 * matched and the viewer may read each). `truncated` passes through.
 */
export function aggregateRecords(
  aggregate: Aggregate,
  bodies: Iterable<Body>,
  truncated: boolean,
): AggregateResult {
  const list = [...bodies];
  const measures: Record<string, MeasureResult> = {};
  for (const name of Object.keys(aggregate).toSorted()) {
    const measure = aggregate[name];
    if (measure !== undefined) measures[name] = measureOf(measure, list);
  }
  return { measures, truncated };
}
