// A validated `summary` node and its aggregate value as `SummaryProps` (ADR-0036): the numbers,
// their text, group labels and bar lengths a host `Summary` component renders.

import type { ReactNode } from 'react';

import type {
  SummaryGroupProps,
  SummaryProps,
  SummaryRowProps,
  SummaryTileProps,
} from './component-props.ts';
import type { JsonValue } from './json.ts';
import type {
  MeasureValue,
  SummaryGroup,
  SummaryLink,
  SummaryNode,
  SummaryTile,
} from './protocol.ts';
import { formatMeasure, groupKeyLabel } from './summary-format.ts';
import type { MeasureFormat } from './summary-format.ts';

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

type Key = SummaryRowProps['key'];

const scalarKey = (value: unknown): Key =>
  typeof value === 'string' || typeof value === 'boolean' ? value : finite(value);

/**
 * One measure's value out of a validated panel's aggregate value. Anything else (no value: a
 * synthetic panel without the key, say) reads as a measure with no records.
 */
function measureOf(value: JsonValue | undefined, measure: string): MeasureValue {
  const measures = isObject(value) ? value['measures'] : undefined;
  const raw = isObject(measures) && Object.hasOwn(measures, measure) ? measures[measure] : null;
  if (!isObject(raw)) return { value: 0, groups: [], otherGroups: 0, otherValue: 0 };
  const groups = Array.isArray(raw['groups'])
    ? raw['groups'].flatMap((group: unknown) => {
        const amount = isObject(group) ? finite(group['value']) : null;
        return isObject(group) && amount !== null
          ? [{ key: scalarKey(group['key']), value: amount }]
          : [];
      })
    : [];
  return {
    value: Object.hasOwn(raw, 'value') ? finite(raw['value']) : 0,
    groups,
    otherGroups: finite(raw['otherGroups']) ?? 0,
    otherValue: finite(raw['otherValue']) ?? 0,
  };
}

const formatOf = (item: {
  readonly format?: MeasureFormat['format'];
  readonly currency?: string;
}): MeasureFormat =>
  item.currency === undefined
    ? { format: item.format ?? 'number' }
    : { format: item.format ?? 'number', currency: item.currency };

type Figure = Pick<
  SummaryTileProps,
  'value' | 'display' | 'exact' | 'format' | 'currency' | 'lowerBound'
>;

/** A number's props: its value and text, its format, and whether it is a minimum. */
function figure(value: number | null, format: MeasureFormat, truncated: boolean): Figure {
  const { display, exact } = formatMeasure(value, format, truncated);
  const lowerBound = truncated && value !== null;
  return format.currency === undefined
    ? { value, display, exact, format: format.format, lowerBound }
    : { value, display, exact, format: format.format, currency: format.currency, lowerBound };
}

/** `amount` as a part of `whole`, from 0 to 1 (0 when the whole is not positive). */
const part = (amount: number, whole: number | null): number =>
  whole !== null && whole > 0 ? Math.min(1, Math.max(0, amount / whole)) : 0;

function tileProps(
  tile: SummaryTile,
  value: JsonValue | undefined,
  truncated: boolean,
  renderLink: (link: SummaryLink) => ReactNode,
): SummaryTileProps {
  const shown = figure(measureOf(value, tile.measure).value, formatOf(tile), truncated);
  const props: SummaryTileProps = Object.assign({ label: tile.label }, shown);
  return tile.link === undefined ? props : Object.assign(props, { link: renderLink(tile.link) });
}

function rowProps(
  row: { readonly key: Key; readonly value: number },
  group: SummaryGroup,
  format: MeasureFormat,
  truncated: boolean,
  wholes: { readonly total: number | null; readonly largest: number },
): SummaryRowProps {
  const { display, exact } = formatMeasure(row.value, format, truncated);
  return {
    key: row.key,
    label: groupKeyLabel(row.key, group.options),
    value: row.value,
    display,
    exact,
    share: part(row.value, wholes.total),
    scale: part(row.value, wholes.largest),
  };
}

function groupProps(
  group: SummaryGroup,
  value: JsonValue | undefined,
  truncated: boolean,
): SummaryGroupProps {
  const measure = measureOf(value, group.measure);
  const format = formatOf(group);
  const groups = measure.groups ?? [];
  const wholes = {
    total: measure.value,
    largest: Math.max(0, ...groups.map((row) => row.value)),
  };
  const otherGroups = measure.otherGroups ?? 0;
  const otherValue = measure.otherValue ?? 0;
  const others =
    otherGroups > 0
      ? Object.assign(
          { groups: otherGroups, value: otherValue },
          formatMeasure(otherValue, format, truncated),
        )
      : null;
  const { value: total, ...shown } = figure(measure.value, format, truncated);
  const rows = groups.map((row) => rowProps(row, group, format, truncated, wholes));
  return Object.assign({ label: group.label, total, rows, others }, shown);
}

/**
 * The props of a `summary` node. `value` is the panel's value at the node's `source` (validated:
 * `{ measures, truncated }`); `renderLink` renders a tile's link through the host's `Link`.
 */
export function summaryProps(
  node: SummaryNode,
  value: JsonValue | undefined,
  renderLink: (link: SummaryLink) => ReactNode,
): SummaryProps {
  const truncated = isObject(value) && value['truncated'] === true;
  return {
    source: node.source,
    tiles: (node.tiles ?? []).map((tile) => tileProps(tile, value, truncated, renderLink)),
    groups: (node.groups ?? []).map((group) => groupProps(group, value, truncated)),
    truncated,
  };
}
