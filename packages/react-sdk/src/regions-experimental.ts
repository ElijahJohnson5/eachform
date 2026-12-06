/**
 * `@eachform/react/regions-experimental`: **EXPERIMENTAL** replaceable regions (work package
 * E6-x, ADR-0031 tentative). Names and shapes will change in E6-p; do not build on them outside
 * the reference app's experiment.
 *
 * ```tsx
 * // Server component: resolve on the server (`@eachform/server/regions-experimental`), render
 * // only the placed blocks, keep the default as children.
 * <EachformRegion name="job.details.main" context={{ jobId }} resolution={region} blocks={blocks}>
 *   <JobSummary jobId={jobId} />
 *   <JobChecklist jobId={jobId} />
 * </EachformRegion>
 * ```
 */

export { EachformRegion, defaultRegionComponents } from './eachform-region.tsx';
export type {
  EachformRegionProps,
  RegionCellProps,
  RegionComponents,
  RegionRowProps,
} from './eachform-region.tsx';
export { REGION_LIMITS, checkRegion } from './validate-region.ts';
export type { RegionCell, RegionCheck, RegionRow, ValidRegion } from './validate-region.ts';
