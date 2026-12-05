/**
 * `@eachform/authoring/plan`: the FeaturePlanV1 checker and lowering (ADR-0015, ADR-0017,
 * ADR-0022, ADR-0026). Pure and local: no network, no filesystem.
 *
 * - {@link checkPlan}: diagnostics with a stable code, a JSON Pointer and an alternative.
 * - {@link lowerPlan}: a plan with pages into a declarative bundle; {@link lowerGuards}: a plan
 *   with guards (and pages) into a source bundle the build worker compiles.
 * - {@link loweredSource}: a lowered bundle as the `source-bundle` `eachform feature push` packs.
 */

export { checkPlan, pointerSegment } from './check.ts';
export type { PlanCheck, PlanDiagnostic, PlanInputs } from './check.ts';
export { lowerPlan, pageTree, stableJson, STORAGE_PATH } from './lower.ts';
export type { LoweredBundle, LoweredFile } from './lower.ts';
export { guardStem, lowerGuards } from './guard-lower.ts';
export type { LoweredGuardBundle } from './guard-lower.ts';
export { loweredSource } from './lowered-bundle.ts';
export type { LoweredSource } from './lowered-bundle.ts';
