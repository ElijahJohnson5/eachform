/**
 * The plan checker's regions (ADR-0031): each reshaped region is a replaceable region of the
 * contract that the catalog offers to plans, its layout places only the region's own blocks and
 * views, each at most once, and its views are read-only (resource `list` or `detail`, collection
 * `list` or `summary`) over the region's context, without links. A block no cell places is
 * hidden: presentation only, the host still decides what each block shows.
 *
 * Codes (`error` unless noted):
 *
 * - `plan.region.unavailable`: not a replaceable region of the contract, or the catalog does not
 *   offer it to plans; `plan.region.mode`: the region does not allow replacing it
 * - `plan.region.block_unknown`: a cell names a block the region does not offer;
 *   `plan.region.block_twice`: a block is placed twice
 * - `plan.region.view_unknown`: a cell names a view the region does not declare;
 *   `plan.region.view_twice`: a view is placed twice; `plan.region.view_unused` (warning): a
 *   declared view no cell places
 * - `plan.region.view_kind`: a view that writes, links or moves (a region only shows)
 * - `plan.region.empty`: the layout places nothing (it would blank the region)
 * - `plan.region.with_guards`: regions and guards in one plan (for now: a guard's compiled build
 *   does not carry region trees yet; put them in two features)
 */

import type { FeaturePlan, PlanRegion, PlanView, RegionDefinition } from '@eachform/protocol';

import { isBoardView, isResourceView, isSummaryView } from './binding.ts';
import { checkCollectionView } from './check-collection-views.ts';
import { checkResourceView } from './check-resource-views.ts';
import { checkSummaryView } from './check-summary-views.ts';
import type { CheckContext, PageScope } from './check-support.ts';
import { list, pointerSegment } from './check-support.ts';
import { propertyNames } from './schema-types.ts';

/** The blocks a region offers, in order, or `undefined` when it is not a replaceable region. */
export function regionBlocks(
  ctx: Pick<CheckContext, 'contract'>,
  region: string,
): RegionDefinition | undefined {
  const slot = Object.hasOwn(ctx.contract.slots, region) ? ctx.contract.slots[region] : undefined;
  return slot?.region;
}

/** The plannable regions of the catalog, by name, sorted. */
function offered(ctx: CheckContext): string[] {
  return Object.values(ctx.catalog.capabilities)
    .flatMap((c) =>
      c?.kind === 'slot' && c.authorable && regionBlocks(ctx, c.name) !== undefined ? [c.name] : [],
    )
    .toSorted();
}

/** Whether `view` only shows (what a region may place). */
function readOnly(view: PlanView): boolean {
  if (isResourceView(view)) return view.links === undefined;
  if (isSummaryView(view)) return true;
  if (isBoardView(view)) return false;
  return view.kind === 'list' && view.links === undefined;
}

/** Every region the plan reshapes, in name order. */
export function checkRegions(ctx: CheckContext): void {
  const regions: NonNullable<FeaturePlan['regions']> = ctx.plan.regions ?? {};
  if (ctx.plan.regions !== undefined && ctx.plan.guards !== undefined) {
    ctx.report(
      'plan.region.with_guards',
      '/regions',
      'a plan cannot rearrange a region and add guards yet',
      'Put the layout and the guards in two features.',
    );
  }
  for (const [name, region] of Object.entries(regions).toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    if (region !== undefined) checkRegion(ctx, name, region);
  }
}

function checkRegion(ctx: CheckContext, name: string, region: PlanRegion): void {
  const { report } = ctx;
  const at = `/regions/${pointerSegment(name)}`;
  const declared = regionBlocks(ctx, name);
  const capability = ctx.capability(`slot:${name}`);
  if (declared === undefined || !capability?.authorable) {
    report(
      'plan.region.unavailable',
      at,
      declared === undefined
        ? `\`${name}\` is not a replaceable region of this app`
        : `region \`${name}\` is not offered to plans${ctx.reasonFor(`slot:${name}`)}`,
      `Reshape one of the regions this app offers: ${list(offered(ctx))}.`,
    );
    return;
  }
  if (!declared.modes.includes('replace')) {
    report(
      'plan.region.mode',
      at,
      `region \`${name}\` cannot be replaced`,
      'Leave this region as the app shows it.',
    );
  }
  for (const permission of capability.permissions) ctx.need(permission, at);
  const views = new Map((region.views ?? []).map((view, index) => [view.id, index]));
  const placedBlocks = new Set<string>();
  const placedViews = new Set<string>();
  region.layout.forEach((row, r) => {
    row.cells.forEach((cell, c) => {
      const cat = `${at}/layout/${r}/cells/${c}`;
      if ('block' in cell) {
        if (!declared.blocks.includes(cell.block)) {
          report(
            'plan.region.block_unknown',
            `${cat}/block`,
            `region \`${name}\` has no block \`${cell.block}\``,
            `Place one of its blocks: ${list(declared.blocks)}.`,
          );
        } else if (placedBlocks.has(cell.block)) {
          report(
            'plan.region.block_twice',
            `${cat}/block`,
            `block \`${cell.block}\` is placed twice`,
            'Place every block at most once; leave a block out to hide it.',
          );
        }
        placedBlocks.add(cell.block);
        return;
      }
      if (!views.has(cell.view)) {
        report(
          'plan.region.view_unknown',
          `${cat}/view`,
          `the region declares no view \`${cell.view}\``,
          `Place one of its views: ${list([...views.keys()].flatMap((id) => (id ? [id] : [])))}, or add it to \`views\`.`,
        );
      } else if (placedViews.has(cell.view)) {
        report(
          'plan.region.view_twice',
          `${cat}/view`,
          `view \`${cell.view}\` is placed twice`,
          'Place every view at most once.',
        );
      }
      placedViews.add(cell.view);
    });
  });
  if (placedBlocks.size === 0 && placedViews.size === 0) {
    report(
      'plan.region.empty',
      `${at}/layout`,
      'the layout places nothing',
      'Place at least one block or view.',
    );
  }
  checkRegionViews(ctx, name, region, at, placedViews);
}

/** The region's views: ids, read-only kinds, and each checked like a page view on the region. */
function checkRegionViews(
  ctx: CheckContext,
  name: string,
  region: PlanRegion,
  at: string,
  placed: ReadonlySet<string>,
): void {
  const surface = ctx.capability(`slot:${name}`);
  const contextSchema = ctx.schemaOf(surface, 'context');
  const scope: PageScope = {
    pageId: name,
    pointer: at,
    surface: name,
    surfaceAuthorable: true,
    contextSchema,
    contextFields: propertyNames(contextSchema),
    support: ctx.storage?.surfaces[name],
    storage: ctx.storage,
    usesContext: false,
  };
  const ids = new Set<string>();
  (region.views ?? []).forEach((view, index) => {
    const pointer = `${at}/views/${index}`;
    if (view.id === undefined || ids.has(view.id)) {
      ctx.report(
        'plan.view.id',
        view.id === undefined ? pointer : `${pointer}/id`,
        view.id === undefined
          ? 'a region view needs an `id` (the cell that places it names it)'
          : `view id \`${view.id}\` is used twice in this region`,
        'Give every view of a region its own id, e.g. "equipment".',
      );
    } else {
      ids.add(view.id);
      if (!placed.has(view.id)) {
        ctx.report(
          'plan.region.view_unused',
          pointer,
          `view \`${view.id}\` is not placed in the layout`,
          'Place it in a cell, or remove it.',
          'warning',
        );
      }
    }
    if (!readOnly(view)) {
      ctx.report(
        'plan.region.view_kind',
        pointer,
        'a region only shows: its views are lists, details or summaries, without links or forms',
        'Use a resource `list` or `detail`, or a collection `list` or `summary`, without `links`; put forms on a page.',
      );
      return;
    }
    if (isResourceView(view)) checkResourceView(ctx, view, pointer, scope, surface);
    else if (isSummaryView(view)) checkSummaryView(ctx, view, pointer, scope);
    else if (!isBoardView(view)) checkCollectionView(ctx, view, pointer, scope);
  });
}
