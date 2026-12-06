/**
 * EXPERIMENTAL (E6-x, ADR-0031 tentative): the browser's check of a region resolution
 * (`@eachform/server/regions-experimental` `experimentalResolveRegion`). The same layout rules as
 * the server (`region-layout.ts` there), plus: every placed block must be one the host supplied,
 * every placed panel must be present and valid (`validatePanel`) and belong to the occupying
 * feature. Anything else is not a replacement, and the region renders the host's default.
 */

import type { ValidPanel } from './protocol.ts';
import { isPlainObject, validatePanel } from './validate.ts';

export type RegionCell = { readonly block: string } | { readonly panel: string };

export interface RegionRow {
  readonly cells: readonly RegionCell[];
}

/** A replacement the browser checked and may render. */
export interface ValidRegion {
  readonly feature: string;
  readonly rows: readonly RegionRow[];
  /** The placed panels by panel id. */
  readonly panels: ReadonlyMap<string, ValidPanel>;
}

export type RegionCheck =
  | { readonly kind: 'default' }
  | { readonly kind: 'replaced'; readonly region: ValidRegion }
  | { readonly kind: 'invalid'; readonly message: string };

export const REGION_LIMITS: {
  readonly maxRows: number;
  readonly maxCellsPerRow: number;
  readonly maxPanels: number;
} = Object.freeze({ maxRows: 8, maxCellsPerRow: 3, maxPanels: 8 });

const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const RESOLUTION_KEYS = new Set(['status', 'region', 'feature', 'layout', 'blocks', 'panels']);

function isSlug(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && SLUG.test(value);
}

class Invalid extends Error {}

function fail(message: string): never {
  throw new Invalid(message);
}

function cellOf(value: unknown, at: string, blocks: ReadonlySet<string>, seen: Set<string>) {
  if (!isPlainObject(value) || Object.keys(value).length !== 1) {
    fail(`${at} must have exactly one of block or panel`);
  }
  const { block, panel } = value;
  if (block !== undefined) {
    if (typeof block !== 'string' || !blocks.has(block)) fail(`${at}.block is not supplied`);
    if (seen.has(`block:${block}`)) fail(`${at}.block is placed twice`);
    seen.add(`block:${block}`);
    return { block };
  }
  if (!isSlug(panel)) fail(`${at} must have exactly one of block or panel`);
  if (seen.has(`panel:${panel}`)) fail(`${at}.panel is placed twice`);
  seen.add(`panel:${panel}`);
  return { panel };
}

function rowsOf(layout: unknown, blocks: ReadonlySet<string>): RegionRow[] {
  if (!isPlainObject(layout) || Object.keys(layout).length !== 1) fail('layout must be { rows }');
  const { rows } = layout;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > REGION_LIMITS.maxRows) {
    fail(`layout must have 1-${REGION_LIMITS.maxRows} rows`);
  }
  const seen = new Set<string>();
  return rows.map((row: unknown, index): RegionRow => {
    const at = `rows[${index}]`;
    if (!isPlainObject(row) || Object.keys(row).length !== 1) fail(`${at} must be { cells }`);
    const { cells } = row;
    if (
      !Array.isArray(cells) ||
      cells.length === 0 ||
      cells.length > REGION_LIMITS.maxCellsPerRow
    ) {
      fail(`${at} must have 1-${REGION_LIMITS.maxCellsPerRow} cells`);
    }
    return {
      cells: cells.map((cell: unknown, cellIndex) =>
        cellOf(cell, `${at}.cells[${cellIndex}]`, blocks, seen),
      ),
    };
  });
}

function panelsOf(value: unknown, feature: string): Map<string, ValidPanel> {
  if (!Array.isArray(value) || value.length > REGION_LIMITS.maxPanels)
    fail('panels must be a list');
  const panels = new Map<string, ValidPanel>();
  value.forEach((raw: unknown, index) => {
    const checked = validatePanel(raw);
    if (!checked.ok) fail(`panels[${index}]: ${checked.code} at ${checked.path}`);
    if (checked.value.feature !== feature) fail(`panels[${index}] is another feature's`);
    if (panels.has(checked.value.panelId)) fail(`panels[${index}] is listed twice`);
    panels.set(checked.value.panelId, checked.value);
  });
  return panels;
}

/**
 * Checks `resolution` for region `name`, given the blocks the host supplied. Anything but a
 * well-formed replacement whose every placed block and panel is present is `default` (an
 * explicit default) or `invalid` (to report); both render the region's children.
 */
export function checkRegion(
  resolution: unknown,
  name: string,
  supplied: ReadonlySet<string>,
): RegionCheck {
  if (!isPlainObject(resolution) || resolution['status'] !== 'replaced') return { kind: 'default' };
  try {
    if (!Object.keys(resolution).every((key) => RESOLUTION_KEYS.has(key))) {
      fail('unknown member');
    }
    if (resolution['region'] !== name) fail(`resolution is for another region`);
    const { feature } = resolution;
    if (!isSlug(feature)) fail('feature must be a feature id');
    const rows = rowsOf(resolution['layout'], supplied);
    const panels = panelsOf(resolution['panels'], feature);
    const placed = rows.flatMap((row) => row.cells);
    const placedBlocks = placed.flatMap((cell) => ('block' in cell ? [cell.block] : []));
    const blocks = resolution['blocks'];
    if (!Array.isArray(blocks) || blocks.join('\n') !== placedBlocks.join('\n')) {
      fail('blocks do not match the layout');
    }
    for (const cell of placed) {
      if ('panel' in cell && !panels.has(cell.panel)) fail(`panel ${cell.panel} is missing`);
    }
    return { kind: 'replaced', region: { feature, rows, panels } };
  } catch (error) {
    if (error instanceof Invalid) return { kind: 'invalid', message: error.message };
    throw error;
  }
}
