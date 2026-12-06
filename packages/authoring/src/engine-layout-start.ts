/**
 * A new feature whose first draft is a layout (ADR-0031): in Studio's region editor an admin can
 * keep a page's layout in "a new customization" and save it before asking for anything in words.
 * A direct edit on a new feature's blank plan is otherwise refused (the model writes the first
 * draft); one made only of region layouts is a complete feature by itself, so it is applied, with
 * a description from the region when the conversation has no name. Pure.
 */

import type { CapabilityCatalog } from '@eachform/protocol';

import type { TurnStart } from './engine-plans.ts';
import type { PlanOpBatch } from './ops/types.ts';

/**
 * Whether `batches` only set region layouts or menu arrangements (ADR-0041) (nothing to remove:
 * the plan has none yet).
 */
export function layoutOnly(batches: readonly PlanOpBatch[]): boolean {
  const ops = batches.flatMap((batch) => batch.ops);
  return (
    ops.length > 0 &&
    ops.every(
      (op) =>
        (op.op === 'replaceRegion' && op.definition !== null) ||
        (op.op === 'arrangeMenu' && op.profile !== null),
    )
  );
}

/** The region's slot in the catalog. */
function slotOf(catalog: CapabilityCatalog, region: string) {
  return Object.values(catalog.capabilities).find(
    (capability) => capability?.kind === 'slot' && capability.name === region,
  );
}

/**
 * `start` ready for a layout-only first draft: its blank plan with the permissions its regions
 * require, and described if it is not.
 */
export function layoutStart(
  start: TurnStart,
  catalog: CapabilityCatalog,
  batches: readonly PlanOpBatch[],
): TurnStart {
  const regions = [
    ...new Set(
      batches.flatMap((batch) =>
        batch.ops.flatMap((op) =>
          op.op === 'replaceRegion' ? [op.region] : op.op === 'arrangeMenu' ? [op.menu] : [],
        ),
      ),
    ),
  ];
  const slots = regions.map((region) => slotOf(catalog, region));
  const permissions = [
    ...new Set([...start.plan.permissions, ...slots.flatMap((slot) => slot?.permissions ?? [])]),
  ].toSorted();
  const labels = regions.map((region, index) => {
    const label = slots[index]?.label ?? region;
    return `${label.charAt(0).toLowerCase()}${label.slice(1)}`;
  });
  const description = start.plan.feature.description ?? `Rearranges ${labels.join(' and ')}.`;
  return {
    ...start,
    plan: { ...start.plan, permissions, feature: { ...start.plan.feature, description } },
  };
}
