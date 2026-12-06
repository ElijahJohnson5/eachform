/**
 * Eval assertions on region layouts (ADR-0031): what the plan's layout of a host region shows
 * first, side by side and not at all, and whether it has one. A cell is named by its host block
 * (`jobChecklist`) or, for the feature's own content, `view:<collection>`. Structure only, never
 * wording.
 */

import type { FeaturePlan, PlanRegion } from '@eachform/protocol';

export interface RegionAssertion {
  readonly kind: 'region';
  readonly region: string;
  /** `none`: the app's usual layout (no layout in the plan). */
  readonly layout: 'some' | 'none';
  /** The first row starts with this cell. */
  readonly first?: string;
  /** These cells share a row. */
  readonly together?: readonly string[];
  /** These blocks are left out. */
  readonly hidden?: readonly string[];
  /** These cells are shown. */
  readonly shown?: readonly string[];
}

/** Each row's cells by name: a block, or `view:<collection>` for the feature's content. */
function rowsOf(definition: PlanRegion): string[][] {
  const collections = new Map(
    (definition.views ?? []).map((view) => [view.id, 'collection' in view ? view.collection : '']),
  );
  return definition.layout.map((row) =>
    row.cells.map((cell) =>
      'block' in cell ? cell.block : `view:${collections.get(cell.view) ?? cell.view}`,
    ),
  );
}

/** Why a region assertion does not hold on `after`, or `undefined` when it does. */
export function failedRegionAssertion(
  assertion: RegionAssertion,
  after: FeaturePlan,
): string | undefined {
  const definition = after.regions?.[assertion.region];
  if (assertion.layout === 'none') {
    return definition === undefined ? undefined : `${assertion.region} still has a layout`;
  }
  if (definition === undefined) return `${assertion.region} has no layout`;
  const rows = rowsOf(definition);
  const cells = new Set(rows.flat());
  const said = JSON.stringify(rows);
  if (assertion.first !== undefined && rows[0]?.[0] !== assertion.first) {
    return `${assertion.first} is not first: ${said}`;
  }
  const together = assertion.together;
  if (together !== undefined && !rows.some((row) => together.every((cell) => row.includes(cell)))) {
    return `${together.join(' and ')} are not side by side: ${said}`;
  }
  const shownHidden = (assertion.hidden ?? []).filter((block) => cells.has(block));
  if (shownHidden.length > 0) return `${shownHidden.join(', ')} still shown: ${said}`;
  const missing = (assertion.shown ?? []).filter((cell) => !cells.has(cell));
  return missing.length > 0 ? `${missing.join(', ')} not shown: ${said}` : undefined;
}
