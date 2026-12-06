// The region editor's model (ADR-0031): an arrangement of a region's cards in rows (1-3 side by
// side), the cards it hides, and the feature content placed beside them. Every gesture is a pure
// function from one arrangement to the next; the editor saves an arrangement as one
// `replaceRegion` batch and previews it in place as a region layout tree. Pure.

import type { UiNode, UiTree } from '@eachform/react';

import type { Batch } from './edit-ops.ts';
import type { RegionOutline } from './types.ts';

export type Cell =
  | { readonly kind: 'block'; readonly block: string }
  | { readonly kind: 'view'; readonly id: string };

export interface Arrangement {
  readonly rows: readonly (readonly Cell[])[];
}

/** Most cells side by side in a row. */
export const MAX_CELLS = 3;
/** Most rows in a layout. */
export const MAX_ROWS = 8;

export const cellKey = (cell: Cell): string =>
  cell.kind === 'block' ? `block:${cell.block}` : `view:${cell.id}`;

/** Where a cell is: its row and its place in the row. */
export interface Place {
  readonly row: number;
  readonly index: number;
}

/** The region's usual layout: its blocks, one per row, in order. */
export function usualArrangement(region: RegionOutline): Arrangement {
  return { rows: region.blocks.map(({ block }) => [{ kind: 'block', block }]) };
}

/** The arrangement the draft has (the usual one when it has none). */
export function arrangementOf(region: RegionOutline): Arrangement {
  if (region.layout === null) return usualArrangement(region);
  return {
    rows: region.layout.layout.map((row) =>
      row.cells.map((cell): Cell =>
        'block' in cell ? { kind: 'block', block: cell.block } : { kind: 'view', id: cell.view },
      ),
    ),
  };
}

export function sameArrangement(a: Arrangement, b: Arrangement): boolean {
  return (
    JSON.stringify(a.rows.map((r) => r.map(cellKey))) ===
    JSON.stringify(b.rows.map((r) => r.map(cellKey)))
  );
}

/** The blocks no row shows, in their usual order. */
export function hiddenBlocks(region: RegionOutline, arrangement: Arrangement): string[] {
  const shown = new Set(arrangement.rows.flat().map(cellKey));
  return region.blocks.flatMap(({ block }) => (shown.has(`block:${block}`) ? [] : [block]));
}

/** The feature content the editor can still place. */
export function unplacedPanels(
  region: RegionOutline,
  arrangement: Arrangement,
): RegionOutline['panels'] {
  const shown = new Set(arrangement.rows.flat().map(cellKey));
  return region.panels.filter((panel) => !shown.has(`view:${panel.id}`));
}

export function find(arrangement: Arrangement, key: string): Place | null {
  for (const [row, cells] of arrangement.rows.entries()) {
    const index = cells.findIndex((cell) => cellKey(cell) === key);
    if (index >= 0) return { row, index };
  }
  return null;
}

/** The arrangement without the cell `key` (and without the row it leaves empty). */
function without(arrangement: Arrangement, key: string): (readonly Cell[])[] {
  return arrangement.rows
    .map((cells) => cells.filter((cell) => cellKey(cell) !== key))
    .filter((cells) => cells.length > 0);
}

function cellOf(arrangement: Arrangement, key: string): Cell | undefined {
  return arrangement.rows.flat().find((cell) => cellKey(cell) === key);
}

/** Moves cell `key` into its own row at `row` (counted after taking it out). */
export function toRow(
  arrangement: Arrangement,
  key: string,
  row: number,
  cell?: Cell,
): Arrangement {
  const moving = cell ?? cellOf(arrangement, key);
  if (!moving) return arrangement;
  const rows = without(arrangement, key);
  if (rows.length >= MAX_ROWS) return arrangement;
  rows.splice(Math.max(0, Math.min(row, rows.length)), 0, [moving]);
  return { rows };
}

/** Puts cell `key` beside cell `target` (after it, or before with `before`). */
export function beside(
  arrangement: Arrangement,
  key: string,
  target: string,
  before = false,
  cell?: Cell,
): Arrangement {
  const moving = cell ?? cellOf(arrangement, key);
  if (!moving || key === target) return arrangement;
  const rows = without(arrangement, key);
  const row = rows.findIndex((cells) => cells.some((c) => cellKey(c) === target));
  const cells = rows[row];
  if (cells === undefined || cells.length >= MAX_CELLS) return arrangement;
  const at = cells.findIndex((c) => cellKey(c) === target) + (before ? 0 : 1);
  rows[row] = [...cells.slice(0, at), moving, ...cells.slice(at)];
  return { rows };
}

/** Moves a cell up or down a row: a cell alone swaps rows; one beside others gets its own row. */
export function moveVertically(arrangement: Arrangement, key: string, by: -1 | 1): Arrangement {
  const place = find(arrangement, key);
  if (!place) return arrangement;
  const alone = (arrangement.rows[place.row]?.length ?? 0) === 1;
  if (!alone) return toRow(arrangement, key, by < 0 ? place.row : place.row + 1);
  const target = place.row + by;
  if (target < 0 || target >= arrangement.rows.length) return arrangement;
  const rows = [...arrangement.rows];
  const [moved] = rows.splice(place.row, 1);
  if (moved) rows.splice(target, 0, moved);
  return { rows };
}

/** Moves a cell left or right within its row. */
export function moveSideways(arrangement: Arrangement, key: string, by: -1 | 1): Arrangement {
  const place = find(arrangement, key);
  const cells = place ? arrangement.rows[place.row] : undefined;
  if (!place || !cells) return arrangement;
  const target = place.index + by;
  if (target < 0 || target >= cells.length) return arrangement;
  const next = [...cells];
  const [moved] = next.splice(place.index, 1);
  if (moved) next.splice(target, 0, moved);
  return { rows: arrangement.rows.map((row, index) => (index === place.row ? next : row)) };
}

/** Joins a cell to the row above it (beside the last cell there), when that row has room. */
export function joinAbove(arrangement: Arrangement, key: string): Arrangement {
  const place = find(arrangement, key);
  const above = place && place.row > 0 ? arrangement.rows[place.row - 1] : undefined;
  const last = above?.at(-1);
  return last ? beside(arrangement, key, cellKey(last)) : arrangement;
}

/** Takes a cell out of its row into a row of its own just below. */
export function ownRow(arrangement: Arrangement, key: string): Arrangement {
  const place = find(arrangement, key);
  return place ? toRow(arrangement, key, place.row + 1) : arrangement;
}

/** Hides a block, or takes feature content off the region. */
export function remove(arrangement: Arrangement, key: string): Arrangement {
  const rows = without(arrangement, key);
  return rows.length === 0 ? arrangement : { rows };
}

/** Shows a hidden block at the end. */
export function show(arrangement: Arrangement, block: string): Arrangement {
  return toRow(arrangement, `block:${block}`, arrangement.rows.length, { kind: 'block', block });
}

/** Places feature content beside `target`, or in a row of its own at the end. */
export function placePanel(
  arrangement: Arrangement,
  id: string,
  target: string | null,
): Arrangement {
  const cell: Cell = { kind: 'view', id };
  const key = cellKey(cell);
  if (target !== null) {
    const next = beside(arrangement, key, target, false, cell);
    if (next !== arrangement) return next;
  }
  return toRow(arrangement, key, arrangement.rows.length, cell);
}

/** The `replaceRegion` batch that saves `arrangement` (the usual layout drops the draft's). */
export function saveBatch(
  region: RegionOutline,
  arrangement: Arrangement,
  usualOk: boolean,
): Batch {
  const usual = sameArrangement(arrangement, usualArrangement(region));
  const views = arrangement.rows
    .flat()
    .flatMap((cell) =>
      cell.kind === 'view' ? region.panels.filter((panel) => panel.id === cell.id) : [],
    )
    .map((panel) => panel.view);
  const definition =
    usual && usualOk
      ? null
      : {
          layout: arrangement.rows.map((cells) => ({
            cells: cells.map((cell) =>
              cell.kind === 'block' ? { block: cell.block } : { view: cell.id },
            ),
          })),
          ...(views.length > 0 ? { views } : {}),
        };
  return { opsVersion: 1, ops: [{ op: 'replaceRegion', region: region.name, definition }] };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The nodes of a saved region tree's feature content, by view id (its data key). */
export function savedViewNodes(tree: unknown): Map<string, UiNode> {
  const found = new Map<string, UiNode>();
  if (!isRecord(tree) || !isRecord(tree['root']) || !isRecord(tree['data'])) return found;
  const keys = Object.keys(tree['data']);
  const rows = Array.isArray(tree['root']['children']) ? tree['root']['children'] : [];
  const cells = rows.flatMap((row: unknown) =>
    isRecord(row) && row['type'] === 'columns' && Array.isArray(row['children'])
      ? row['children']
      : [row],
  );
  for (const cell of cells) {
    if (!isRecord(cell) || cell['type'] === 'hostBlock') continue;
    const text = JSON.stringify(cell);
    const key = keys.find(
      (name) => text.includes(`"data.${name}.`) || text.includes(`"data.${name}"`),
    );
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a node of a validated tree
    if (key !== undefined) found.set(key, cell as unknown as UiNode);
  }
  return found;
}

/**
 * The layout tree to preview `arrangement` in place: host blocks as they are, saved feature
 * content as the draft lowered it, and content not saved yet as a short note. Its data is the
 * saved tree's, so the draft's live data fills it.
 */
export function previewTree(
  region: RegionOutline,
  arrangement: Arrangement,
  saved: unknown,
): UiTree {
  const nodes = savedViewNodes(saved);
  const data: UiTree['data'] =
    isRecord(saved) && isRecord(saved['data'])
      ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a validated tree's data
        (saved['data'] as UiTree['data'])
      : {};
  const node = (cell: Cell): UiNode => {
    if (cell.kind === 'block') return { type: 'hostBlock', block: cell.block };
    const title = region.panels.find((panel) => panel.id === cell.id)?.title ?? 'Your list';
    return (
      nodes.get(cell.id) ?? {
        type: 'stack',
        gap: 'sm',
        children: [
          { type: 'text', value: title, tone: 'strong' },
          { type: 'text', value: 'Shows here with your data once you save.', tone: 'muted' },
        ],
      }
    );
  };
  return {
    protocol: 1,
    data,
    root: {
      type: 'stack',
      gap: 'lg',
      children: arrangement.rows.map((cells): UiNode => {
        const [first, ...rest] = cells.map(node);
        if (first === undefined) return { type: 'stack', children: [] };
        return rest.length === 0 ? first : { type: 'columns', children: [first, ...rest] };
      }),
    },
  };
}
