/**
 * EXPERIMENTAL (E6-x, ADR-0031 tentative): the arrangement a region replacement gives a host
 * region. A layout is rows of side-by-side cells; a cell is a host block (by name) or the
 * occupying feature's panel in the region (by panel id). A block that no cell names is hidden.
 *
 * A layout carries names only, never props or data: a block always receives the region's own
 * context, re-resolved by the host, so a layout cannot widen what a block shows. Not a protocol
 * document yet; E6-p moves it into the protocol (ui-tree `hostBlock` node or a manifest
 * `regions` section) with Rust and TS conformance. The browser checks the same rules
 * (`@eachform/react` `validate-region.ts`).
 */

/** A host block, by its registered name (e.g. `jobChecklist`). */
export interface RegionBlockCell {
  readonly block: string;
}

/** The occupying feature's panel in the region, by its panel id (e.g. `equipment`). */
export interface RegionPanelCell {
  readonly panel: string;
}

export type RegionCell = RegionBlockCell | RegionPanelCell;

/** One row: its cells side by side on a wide screen, stacked on a narrow one. */
export interface RegionRow {
  readonly cells: readonly RegionCell[];
}

export interface RegionLayout {
  readonly rows: readonly RegionRow[];
}

export const REGION_LIMITS: {
  readonly maxRows: number;
  readonly maxCellsPerRow: number;
  readonly maxBlocks: number;
} = Object.freeze({ maxRows: 8, maxCellsPerRow: 3, maxBlocks: 16 });

/**
 * A block's name: a contract component name (`componentName`, e.g. `jobChecklist`). Blocks are
 * registered as contract components, so the contract versions them and a feature manifest can
 * require them (`requires.components`), checked by the runtime like any other primitive.
 */
export const BLOCK_NAME: RegExp = /^[a-z][A-Za-z0-9]{0,63}$/;
/** The protocol's `featureId` and `panelId` (kebab-case slugs, at most 64 characters). */
export const SLUG: RegExp = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

/** One cell's problems; `seen` collects the names placed so far (each at most once). */
function checkCell(
  cell: unknown,
  at: string,
  blocks: ReadonlySet<string>,
  seen: Set<string>,
): string[] {
  if (!isRecord(cell)) return [`${at} must be an object`];
  if (Object.keys(cell).length !== 1 || !onlyKeys(cell, ['block', 'panel'])) {
    return [`${at} must have exactly one of block or panel`];
  }
  const block = cell['block'];
  const panel = cell['panel'];
  if (block !== undefined) {
    if (typeof block !== 'string' || !blocks.has(block)) {
      return [`${at}.block is not a block of this region`];
    }
    if (seen.has(`block:${block}`)) return [`${at}.block ${block} is placed twice`];
    seen.add(`block:${block}`);
    return [];
  }
  if (typeof panel !== 'string' || panel.length > 64 || !SLUG.test(panel)) {
    return [`${at}.panel must be a panel id`];
  }
  if (seen.has(`panel:${panel}`)) return [`${at}.panel ${panel} is placed twice`];
  seen.add(`panel:${panel}`);
  return [];
}

/**
 * Problems of `value` as a layout for a region whose blocks are `blocks` (empty: valid). Unknown
 * members, unknown blocks, a name placed twice, empty rows and limits are all refused.
 */
export function checkRegionLayout(value: unknown, blocks: ReadonlySet<string>): string[] {
  if (!isRecord(value) || !onlyKeys(value, ['rows']) || !Array.isArray(value['rows'])) {
    return ['layout must be { rows: [...] }'];
  }
  const rows: readonly unknown[] = value['rows'];
  if (rows.length === 0 || rows.length > REGION_LIMITS.maxRows) {
    return [`layout must have 1-${REGION_LIMITS.maxRows} rows`];
  }
  const seen = new Set<string>();
  const problems: string[] = [];
  rows.forEach((row, index) => {
    const at = `rows[${index}]`;
    if (!isRecord(row) || !onlyKeys(row, ['cells']) || !Array.isArray(row['cells'])) {
      problems.push(`${at} must be { cells: [...] }`);
      return;
    }
    const cells: readonly unknown[] = row['cells'];
    if (cells.length === 0 || cells.length > REGION_LIMITS.maxCellsPerRow) {
      problems.push(`${at} must have 1-${REGION_LIMITS.maxCellsPerRow} cells`);
      return;
    }
    cells.forEach((cell, cellIndex) => {
      problems.push(...checkCell(cell, `${at}.cells[${cellIndex}]`, blocks, seen));
    });
  });
  return problems;
}

/** The block names a layout places, in layout order. */
export function placedBlocks(layout: RegionLayout): string[] {
  return layout.rows.flatMap((row) =>
    row.cells.flatMap((cell) => ('block' in cell ? [cell.block] : [])),
  );
}

/** The panel ids a layout places, in layout order. */
export function placedPanels(layout: RegionLayout): string[] {
  return layout.rows.flatMap((row) =>
    row.cells.flatMap((cell) => ('panel' in cell ? [cell.panel] : [])),
  );
}
