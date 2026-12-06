/**
 * `@eachform/server/regions-experimental`: **EXPERIMENTAL** replaceable regions and host blocks
 * (work package E6-x, ADR-0031 tentative). Names and shapes will change in E6-p; do not build on
 * them outside the reference app's experiment.
 *
 * ```ts
 * experimentalBlock(eachform, 'jobChecklist', { version: '1.0.0', description, props: JobRef });
 * experimentalRegion(eachform, 'job.details.main', {
 *   version: '1.0.0', description, context: JobRef, modes: ['replace'],
 *   blocks: ['jobSummary', 'jobChecklist', 'jobPhotos'],
 *   permissions: ['jobs.read'], resources: ['jobs.get'],
 *   replacements: { 'job-workbench': { rows: [{ cells: [{ block: 'jobChecklist' }, { panel: 'equipment' }] }] } },
 * });
 * // In the server-rendered page:
 * const region = await experimentalResolveRegion(eachform, trustedContext, {
 *   region: 'job.details.main', context: { jobId },
 * });
 * const blocks = regionBlocks(region, { jobChecklist: () => <JobChecklist jobId={jobId} /> });
 * // <EachformRegion name="job.details.main" context={{ jobId }} resolution={region} blocks={blocks}>
 * //   {default children}
 * // </EachformRegion>   (from @eachform/react/regions-experimental)
 * ```
 */

import { registerBlock, registerRegion } from './region-register.ts';
import type { BlockOptions, RegionOptions } from './region-register.ts';
import { resolveRegion } from './region-resolve.ts';
import type { RegionResolution, ResolveRegionOptions } from './region-resolve.ts';
import type { SchemaSource } from './schema.ts';
import { serverStateOf } from './server.ts';
import type { EachformServer } from './server.ts';

export { REGION_LIMITS, checkRegionLayout } from './region-layout.ts';
export type {
  RegionBlockCell,
  RegionCell,
  RegionLayout,
  RegionPanelCell,
  RegionRow,
} from './region-layout.ts';
export { regionBlocks } from './region-resolve.ts';
export type {
  RegionDefaultReason,
  RegionResolution,
  ResolveRegionOptions,
} from './region-resolve.ts';
export type { BlockOptions, RegionMode, RegionOptions } from './region-register.ts';

/**
 * Registers a host block: a contract component the host renders inside a region, with the
 * region's context as its props. Register blocks before the regions that offer them.
 *
 * @throws {EachformConfigError} for an invalid name or a duplicate
 */
export function experimentalBlock<THost>(
  server: EachformServer<THost>,
  name: string,
  options: BlockOptions,
): void {
  registerBlock(serverStateOf(server), name, options);
}

/**
 * Registers a replaceable region: a slot (exported in the contract like any slot) whose
 * replacement arranges the listed blocks and the occupying feature's panel, falling back to the
 * page's own children.
 *
 * @throws {EachformConfigError} for invalid modes, blocks or replacement layouts
 */
export function experimentalRegion<C extends SchemaSource, THost>(
  server: EachformServer<THost>,
  name: string,
  options: RegionOptions<C, THost>,
): void {
  registerRegion(serverStateOf(server), name, options);
}

/**
 * Resolves a region for the signed-in actor (pass what `resolveContext` would return for the
 * request), for a server-rendered page. Never throws for runtime or tenant state; see
 * {@link RegionResolution}.
 */
export function experimentalResolveRegion<THost>(
  server: EachformServer<THost>,
  context: unknown,
  options: ResolveRegionOptions,
): Promise<RegionResolution> {
  return resolveRegion(serverStateOf(server), context, options);
}
