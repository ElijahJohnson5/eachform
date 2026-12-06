/**
 * Lowering a plan's `regions` (ADR-0031): each reshaped region becomes one UI tree,
 * `regions/<region-in-kebab-case>.json`, under the manifest's `ui[<region>]`, so the runtime
 * serves it as the region's one panel (its id is the file name). The tree is a `stack` (gap `lg`)
 * of the layout's rows; a row of one cell is that cell, a row of several a `columns` node; a block
 * cell is a `hostBlock` node, a view cell the view lowered exactly as on a page (its id is its
 * data key). The manifest requires the region's slot and every block the layout places; a block
 * it leaves out is hidden (presentation only).
 */

import { validateValue } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan, PlanRegion, UiTree } from '@eachform/protocol';

/** `lower.ts`'s page lowering (passed in: this module is imported by it). */
export type PageLowering = (
  page: NonNullable<FeaturePlan['pages'][string]>,
  plan: FeaturePlan,
  catalog: CapabilityCatalog,
) => UiTree;

/** The bundle path of region `name`'s tree: its name in kebab case (`job.details.main`). */
export function regionPath(name: string): string {
  const kebab = name.replaceAll('.', '-').replaceAll(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  return `regions/${kebab}.json`;
}

/** The blocks `region`'s layout places, in layout order. */
export function placedRegionBlocks(region: PlanRegion): string[] {
  return region.layout.flatMap((row) => row.cells.flatMap((c) => ('block' in c ? [c.block] : [])));
}

/** The UI tree of one reshaped region (checked plan). */
export function regionTree(
  name: string,
  region: PlanRegion,
  plan: FeaturePlan,
  catalog: CapabilityCatalog,
  pageTree: PageLowering,
): UiTree {
  const data: Record<string, unknown> = {};
  const views = new Map<string, unknown>();
  for (const view of region.views ?? []) {
    if (view.id === undefined) continue;
    // A one-view page on the region's surface lowers the view exactly as a page would.
    const tree = pageTree(
      { surface: name, slug: 'region', title: name, views: [view] },
      plan,
      catalog,
    );
    Object.assign(data, tree.data);
    views.set(view.id, tree.root);
  }
  const cell = (c: PlanRegion['layout'][number]['cells'][number]): unknown =>
    'block' in c ? { type: 'hostBlock', block: c.block } : views.get(c.view);
  const rows = region.layout.map((row) =>
    row.cells.length === 1
      ? cell(row.cells[0])
      : { type: 'columns', children: row.cells.map(cell) },
  );
  const tree = { protocol: 1, data, root: { type: 'stack', gap: 'lg', children: rows } };
  validateValue('ui-tree', tree);
  return tree;
}
