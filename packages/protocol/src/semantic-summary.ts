// Aggregate queries and `summary` nodes (ADR-0036): the measures of each aggregate query, the
// summary nodes that show them, and the `{ measures, truncated }` value a response binds to an
// aggregate query's key. Mirrors crates/protocol/src/semantic/summary.rs.

import { canonicalize } from './canonical.ts';
import { isObject } from './semantic-json.ts';
import type { JsonObject } from './semantic-json.ts';

/** Most groups a grouped measure returns when its query sets no `top`. */
export const DEFAULT_GROUP_TOP = 6;

const list = (value: unknown): unknown[] => (Array.isArray(value) ? (value as unknown[]) : []);
const str = (value: JsonObject, key: string): string => {
  const member = value[key];
  return typeof member === 'string' ? member : '';
};

/** The `aggregate` member of the query at data key `key`, when it is an aggregate query. */
export function aggregateOf(data: JsonObject, key: unknown): JsonObject | undefined {
  if (typeof key !== 'string' || !Object.hasOwn(data, key)) return undefined;
  const source = data[key];
  const query = isObject(source) ? source['query'] : undefined;
  const aggregate = isObject(query) ? query['aggregate'] : undefined;
  return isObject(aggregate) ? aggregate : undefined;
}

/** Every aggregate query's measures: a `sum` names `field`, a `count` does not; `top` needs `groupBy`. */
export function checkAggregates(data: JsonObject): void {
  for (const key of Object.keys(data)) {
    const measures = aggregateOf(data, key);
    if (measures === undefined) continue;
    for (const [name, measure] of Object.entries(measures)) {
      if (!isObject(measure)) continue;
      const at = `data.${key}.query.aggregate.${name}`;
      const op = str(measure, 'op');
      const field = Object.hasOwn(measure, 'field');
      if (op === 'sum' && !field) throw new Error(`${at}: a sum needs \`field\``);
      if (op === 'count' && field) throw new Error(`${at}: a count has no \`field\``);
      if (Object.hasOwn(measure, 'top') && !Object.hasOwn(measure, 'groupBy')) {
        throw new Error(`${at}: \`top\` needs \`groupBy\``);
      }
    }
  }
}

/**
 * One `summary` node: its source is an aggregate query; tiles show ungrouped measures and groups
 * grouped ones, each measure once; `money` only for a sum, with `currency` (and `currency` only
 * with `money`). `used` collects the measures every summary node of the tree shows.
 */
export function checkSummaryNode(data: JsonObject, node: JsonObject, used: Set<string>): void {
  const source = str(node, 'source');
  const measures = aggregateOf(data, source);
  if (measures === undefined) {
    throw new Error(`summary source \`${source}\` is not an aggregate query of the tree`);
  }
  const tiles = list(node['tiles']);
  const groups = list(node['groups']);
  if (tiles.length === 0 && groups.length === 0) {
    throw new Error(`summary of \`${source}\` shows no tile or group`);
  }
  const items = [
    ...tiles.map((item) => ({ item, grouped: false })),
    ...groups.map((item) => ({ item, grouped: true })),
  ];
  for (const { item, grouped } of items) {
    if (!isObject(item)) continue;
    const name = str(item, 'measure');
    const measure = Object.hasOwn(measures, name) ? measures[name] : undefined;
    if (!isObject(measure)) {
      throw new Error(
        `summary of \`${source}\` shows \`${name}\`, which is not one of its measures`,
      );
    }
    const key = `${source}.${name}`;
    if (used.has(key)) throw new Error(`summary of \`${source}\` shows \`${name}\` twice`);
    used.add(key);
    if (Object.hasOwn(measure, 'groupBy') !== grouped) {
      throw new Error(
        grouped
          ? `summary group \`${name}\` shows a measure that is not grouped`
          : `summary tile \`${name}\` shows a grouped measure`,
      );
    }
    const money = str(item, 'format') === 'money';
    if (money && str(measure, 'op') !== 'sum') {
      throw new Error(`summary \`${name}\`: money format is only for a sum`);
    }
    if (money !== Object.hasOwn(item, 'currency')) {
      throw new Error(
        `summary \`${name}\`: \`currency\` goes with the money format, and only with it`,
      );
    }
  }
}

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/**
 * A response's value for an aggregate query with `measures`: `{ measures, truncated }` with
 * exactly the query's measure keys, each `{ value }` (a number or null), grouped ones also
 * `groups` (at most `top` `{ key, value }`, keys distinct scalars or null), `otherGroups` and
 * `otherValue`.
 */
export function checkAggregateResult(measures: JsonObject, value: unknown, at: string): void {
  const shape = `${at} is not an aggregate result ({ measures, truncated })`;
  if (!isObject(value)) throw new Error(shape);
  const keys = Object.keys(value).toSorted();
  if (keys.join(',') !== 'measures,truncated' || typeof value['truncated'] !== 'boolean') {
    throw new Error(shape);
  }
  const answered = value['measures'];
  if (!isObject(answered)) throw new Error(shape);
  if (Object.keys(answered).toSorted().join(',') !== Object.keys(measures).toSorted().join(',')) {
    throw new Error(`${at}.measures keys differ from the query's measures`);
  }
  for (const [name, measure] of Object.entries(measures)) {
    const where = `${at}.measures.${name}`;
    const answer = answered[name];
    if (!isObject(answer) || !isObject(measure)) throw new Error(`${where} is not an object`);
    const total = answer['value'];
    if (!(isNumber(total) || total === null)) {
      throw new Error(`${where}.value is not a number or null`);
    }
    if (!Object.hasOwn(measure, 'groupBy')) {
      if (Object.keys(answer).length !== 1) {
        throw new Error(`${where} has members other than \`value\``);
      }
      continue;
    }
    const others = answer['otherGroups'];
    if (
      Object.keys(answer).length !== 4 ||
      !isNumber(answer['otherValue']) ||
      !(typeof others === 'number' && Number.isSafeInteger(others) && others >= 0)
    ) {
      throw new Error(
        `${where} is not a grouped result ({ value, groups, otherGroups, otherValue })`,
      );
    }
    const top = typeof measure['top'] === 'number' ? measure['top'] : DEFAULT_GROUP_TOP;
    const groups = answer['groups'];
    if (!Array.isArray(groups) || groups.length > top) {
      throw new Error(`${where}.groups is not an array of at most ${top} groups`);
    }
    const seen = new Set<string>();
    for (const [index, group] of (groups as unknown[]).entries()) {
      const key = isObject(group) ? group['key'] : undefined;
      const scalar = key === null || ['string', 'number', 'boolean'].includes(typeof key);
      if (
        !isObject(group) ||
        Object.keys(group).length !== 2 ||
        !scalar ||
        !isNumber(group['value'])
      ) {
        throw new Error(`${where}.groups[${index}] is not { key, value }`);
      }
      const canonical = canonicalize(key);
      if (seen.has(canonical)) throw new Error(`${where}.groups[${index}] repeats a key`);
      seen.add(canonical);
    }
  }
}
