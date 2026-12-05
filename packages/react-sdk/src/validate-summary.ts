// Aggregate queries, `summary` nodes and aggregate results (ADR-0036), mirroring the protocol's
// schema and `semantic-summary.ts`: the browser renders only a summary the protocol allows, over
// a value shaped exactly as its query's measures.

import {
  CURRENCY_CODE_PATTERN,
  DATA_KEY_PATTERN,
  FIELD_NAME_PATTERN,
  INPUT_FIELD_PATTERN,
  LIMITS,
  MEASURE_KEY_PATTERN,
  PAGE_SLUG_PATTERN,
} from './protocol.ts';
import type {
  Aggregate,
  JsonObject,
  Measure,
  NumberFormat,
  ScalarLiteral,
  SummaryGroup,
  SummaryLink,
  SummaryNode,
  SummaryTile,
} from './protocol.ts';
import type { NodeContext, TreeScope } from './validate-expressions.ts';
import {
  Invalid,
  bounded,
  boundedMap,
  codePointLength,
  enumValue,
  keys,
  messageString,
  object,
  patterned,
} from './validate-primitives.ts';
import type { PlainObject } from './validate-primitives.ts';

const MEASURE_OPS = ['count', 'sum'] as const;
const NUMBER_FORMATS = ['number', 'money'] as const;

/** A string (a `message`), a finite number or a boolean; never null. */
function scalarLiteral(value: unknown, path: string): ScalarLiteral {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Invalid('bad_number', path, 'must be a finite number');
    return value;
  }
  return messageString(value, path);
}

function scalarMap(
  value: unknown,
  path: string,
  what: string,
  max: number,
  pattern: RegExp,
): Record<string, ScalarLiteral> {
  const map = boundedMap(value, path, what, max, pattern);
  const out: Record<string, ScalarLiteral> = {};
  for (const [name, item] of Object.entries(map))
    out[name] = scalarLiteral(item, `${path}/${name}`);
  return out;
}

const fieldName = (value: unknown, path: string): string =>
  patterned(value, path, FIELD_NAME_PATTERN, LIMITS.maxNameLength);

/** One measure: `count`, or `sum` of `field`; optional `where` (1-2), `groupBy` and `top`. */
function measure(value: unknown, path: string): Measure {
  const raw = object(value, path, 'measure');
  keys(raw, path, ['op'], ['field', 'where', 'groupBy', 'top']);
  const op = enumValue(raw['op'], `${path}/op`, MEASURE_OPS);
  const out: Measure = { op };
  if (raw['field'] !== undefined) out.field = fieldName(raw['field'], `${path}/field`);
  if (op === 'sum' && out.field === undefined) {
    throw new Invalid('missing_field', `${path}/field`, 'a sum needs a field');
  }
  if (op === 'count' && out.field !== undefined) {
    throw new Invalid('unknown_key', `${path}/field`, 'a count has no field');
  }
  if (raw['where'] !== undefined) {
    const where = scalarMap(
      raw['where'],
      `${path}/where`,
      'where',
      LIMITS.maxWhereFields,
      FIELD_NAME_PATTERN,
    );
    if (Object.keys(where).length === 0) {
      throw new Invalid('bad_type', `${path}/where`, 'where names at least one field');
    }
    out.where = where;
  }
  if (raw['groupBy'] !== undefined) out.groupBy = fieldName(raw['groupBy'], `${path}/groupBy`);
  const top = raw['top'];
  if (top !== undefined) {
    if (out.groupBy === undefined) {
      throw new Invalid('unknown_key', `${path}/top`, 'top needs groupBy');
    }
    if (typeof top !== 'number' || !Number.isInteger(top) || top < 1 || top > LIMITS.maxGroupTop) {
      throw new Invalid(
        'bad_number',
        `${path}/top`,
        `top is an integer from 1 to ${LIMITS.maxGroupTop}`,
      );
    }
    out.top = top;
  }
  return out;
}

/** A query's `aggregate`: 1 to 8 measures by measure key. */
export function aggregate(value: unknown, path: string): Aggregate {
  const map = boundedMap(value, path, 'aggregate', LIMITS.maxMeasures, MEASURE_KEY_PATTERN);
  const out: Record<string, Measure> = {};
  for (const [name, item] of Object.entries(map)) out[name] = measure(item, `${path}/${name}`);
  if (Object.keys(out).length === 0) {
    throw new Invalid('bad_type', path, 'an aggregate has at least one measure');
  }
  return out;
}

/**
 * `format` and `currency` of `raw` onto `target`: `money` only for a sum and only with a currency,
 * and a currency only with `money`.
 */
function numberFormat(
  target: { format?: NumberFormat; currency?: string },
  raw: PlainObject,
  path: string,
  measured: Measure,
): void {
  const format =
    raw['format'] === undefined
      ? undefined
      : enumValue(raw['format'], `${path}/format`, NUMBER_FORMATS);
  const currency =
    raw['currency'] === undefined
      ? undefined
      : patterned(raw['currency'], `${path}/currency`, CURRENCY_CODE_PATTERN, 3);
  if (format === 'money' && measured.op !== 'sum') {
    throw new Invalid('bad_enum', `${path}/format`, 'money is only for a sum');
  }
  if ((format === 'money') !== (currency !== undefined)) {
    throw new Invalid(
      'missing_field',
      `${path}/currency`,
      'currency goes with money, only with it',
    );
  }
  if (format !== undefined) target.format = format;
  if (currency !== undefined) target.currency = currency;
}

function summaryLink(value: unknown, path: string): SummaryLink {
  const raw = object(value, path, 'link');
  keys(raw, path, ['label', 'page'], ['context']);
  const label = messageString(raw['label'], `${path}/label`);
  const page = patterned(raw['page'], `${path}/page`, PAGE_SLUG_PATTERN, LIMITS.maxSlugLength);
  if (raw['context'] === undefined) return { label, page };
  const context = scalarMap(
    raw['context'],
    `${path}/context`,
    'context',
    LIMITS.maxLinkContext,
    INPUT_FIELD_PATTERN,
  );
  return { label, page, context };
}

/** A group's `options`: at most 32 labels by key (1 to 64 characters). */
function groupOptions(value: unknown, path: string): Record<string, string> {
  const raw = object(value, path, 'options');
  const names = Object.keys(raw);
  if (names.length > LIMITS.maxGroupOptions) {
    throw new Invalid('too_many_items', path, `at most ${LIMITS.maxGroupOptions} options`);
  }
  const out: Record<string, string> = {};
  for (const name of names) {
    const length = codePointLength(name);
    if (length < 1 || length > LIMITS.maxGroupOptionKeyLength || !name.isWellFormed()) {
      throw new Invalid('bad_string', path, 'invalid option key');
    }
    out[name] = messageString(raw[name], `${path}/${name}`);
  }
  return out;
}

/**
 * A `summary` node: its `source` an aggregate query of the tree, each tile an ungrouped measure
 * and each group a grouped one, every measure shown once in the tree; not in a form or list item.
 */
export function summaryNode(
  raw: PlainObject,
  path: string,
  scope: TreeScope,
  ctx: NodeContext,
): SummaryNode {
  if (ctx.form !== null) throw new Invalid('bad_scope', path, 'summaries cannot be inside forms');
  if (ctx.inList) throw new Invalid('bad_scope', path, 'summaries cannot be inside list items');
  keys(raw, path, ['type', 'source'], ['tiles', 'groups']);
  const source = patterned(raw['source'], `${path}/source`, DATA_KEY_PATTERN, LIMITS.maxIdLength);
  if (!scope.declared.has(source)) {
    throw new Invalid('undeclared_data', `${path}/source`, 'source names no data key of the tree');
  }
  const measures = scope.aggregates.get(source);
  if (measures === undefined) {
    throw new Invalid('bad_bind', `${path}/source`, 'source must be an aggregate query');
  }
  const shown = (item: PlainObject, at: string, grouped: boolean): Measure => {
    const name = patterned(
      item['measure'],
      `${at}/measure`,
      MEASURE_KEY_PATTERN,
      LIMITS.maxNameLength,
    );
    const found = Object.hasOwn(measures, name) ? measures[name] : undefined;
    if (found === undefined) {
      throw new Invalid('undeclared_data', `${at}/measure`, 'not a measure of the source');
    }
    const used = `${source}.${name}`;
    if (scope.summaries.has(used)) {
      throw new Invalid('duplicate_id', `${at}/measure`, 'a measure is shown at most once');
    }
    scope.summaries.add(used);
    if ((found.groupBy !== undefined) !== grouped) {
      throw new Invalid(
        'bad_type',
        `${at}/measure`,
        grouped ? 'a group shows a grouped measure' : 'a tile shows an ungrouped measure',
      );
    }
    return found;
  };
  const tiles = (
    raw['tiles'] === undefined
      ? []
      : bounded(raw['tiles'], `${path}/tiles`, 'tiles', LIMITS.maxSummaryTiles)
  ).map((value, index): SummaryTile => {
    const at = `${path}/tiles/${index}`;
    const item = object(value, at, 'tile');
    keys(item, at, ['measure', 'label'], ['format', 'currency', 'link']);
    const found = shown(item, at, false);
    const tile: SummaryTile = {
      measure: String(item['measure']),
      label: messageString(item['label'], `${at}/label`),
    };
    numberFormat(tile, item, at, found);
    if (item['link'] !== undefined) tile.link = summaryLink(item['link'], `${at}/link`);
    return tile;
  });
  const groups = (
    raw['groups'] === undefined
      ? []
      : bounded(raw['groups'], `${path}/groups`, 'groups', LIMITS.maxSummaryGroups)
  ).map((value, index): SummaryGroup => {
    const at = `${path}/groups/${index}`;
    const item = object(value, at, 'group');
    keys(item, at, ['measure', 'label'], ['format', 'currency', 'options']);
    const found = shown(item, at, true);
    const group: SummaryGroup = {
      measure: String(item['measure']),
      label: messageString(item['label'], `${at}/label`),
    };
    numberFormat(group, item, at, found);
    if (item['options'] !== undefined) {
      group.options = groupOptions(item['options'], `${at}/options`);
    }
    return group;
  });
  if (tiles.length === 0 && groups.length === 0) {
    throw new Invalid('missing_field', path, 'a summary shows at least one tile or group');
  }
  return {
    type: 'summary',
    source,
    ...(raw['tiles'] === undefined ? {} : { tiles }),
    ...(raw['groups'] === undefined ? {} : { groups }),
  };
}

const finite = (value: unknown, path: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Invalid('bad_number', path, 'must be a finite number');
  }
  return value;
};

/** A group key: a string, finite number, boolean or null. */
function groupKey(value: unknown, path: string): string | number | boolean | null {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    if (typeof value === 'string' && !value.isWellFormed()) {
      throw new Invalid('bad_string', path, 'contains a lone surrogate');
    }
    return value;
  }
  return finite(value, path);
}

/**
 * An aggregate query's value: exactly `{ measures, truncated }`, `measures` with exactly the
 * query's measure keys, each `{ value }` (a number or null), a grouped one also `groups` (at most
 * `top` distinct `{ key, value }`), `otherGroups` (a count) and `otherValue`.
 */
export function aggregateResult(value: unknown, measures: Aggregate, path: string): JsonObject {
  const raw = object(value, path, 'aggregate result');
  keys(raw, path, ['measures', 'truncated'], []);
  if (typeof raw['truncated'] !== 'boolean') {
    throw new Invalid('bad_type', `${path}/truncated`, 'truncated must be a boolean');
  }
  const at = `${path}/measures`;
  const answered = object(raw['measures'], at, 'measures');
  const names = Object.keys(measures);
  if (
    Object.keys(answered).length !== names.length ||
    !names.every((name) => Object.hasOwn(answered, name))
  ) {
    throw new Invalid('data_mismatch', at, "measures must equal the query's measures");
  }
  const out: Record<string, JsonObject> = {};
  for (const name of names) {
    const where = `${at}/${name}`;
    const answer = object(answered[name], where, 'measure value');
    const total = answer['value'] === null ? null : finite(answer['value'], `${where}/value`);
    const grouped = measures[name]?.groupBy !== undefined;
    if (!grouped) {
      keys(answer, where, ['value'], []);
      out[name] = { value: total };
      continue;
    }
    keys(answer, where, ['value', 'groups', 'otherGroups', 'otherValue'], []);
    const others = answer['otherGroups'];
    if (typeof others !== 'number' || !Number.isSafeInteger(others) || others < 0) {
      throw new Invalid('bad_number', `${where}/otherGroups`, 'must be a count');
    }
    const top = measures[name]?.top ?? LIMITS.defaultGroupTop;
    const seen = new Set<string>();
    const groups = bounded(answer['groups'], `${where}/groups`, 'groups', top).map(
      (group, index) => {
        const g = `${where}/groups/${index}`;
        const item = object(group, g, 'group');
        keys(item, g, ['key', 'value'], []);
        const key = groupKey(item['key'], `${g}/key`);
        const id = JSON.stringify(key);
        if (seen.has(id)) throw new Invalid('duplicate_id', `${g}/key`, 'group keys are distinct');
        seen.add(id);
        return { key, value: finite(item['value'], `${g}/value`) };
      },
    );
    out[name] = {
      value: total,
      groups,
      otherGroups: others,
      otherValue: finite(answer['otherValue'], `${where}/otherValue`),
    };
  }
  return { measures: out, truncated: raw['truncated'] };
}
