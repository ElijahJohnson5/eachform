/**
 * `@eachform/authoring/ops`: plan operations (ADR-0029). Pure and local: no network, no clock.
 *
 * - {@link parsePlanOps}: an untrusted batch (a model's tool call, a browser edit) into typed ops.
 * - {@link applyOps}: a batch applied atomically and checked, with its changelog.
 * - {@link invertOps}: the batch that undoes a batch. {@link rebaseOps}: a batch re-applied onto a
 *   newer saved draft, with conflicts in product language.
 * - {@link planOpsSchema}: the batch JSON Schema, for a model's tool definition.
 */

export { applyOps, opProblemLine } from './apply.ts';
export { blankPlan } from './blank.ts';
export { changeLines } from './changelog.ts';
export { invertOps } from './invert.ts';
export { OP_SUMMARIES } from './members.ts';
export { normalizePage, normalizePlan } from './normalize.ts';
export { parsePlanOps } from './parse.ts';
export type { ParsedOps } from './parse.ts';
export { changeNoun, conflictText, rebaseOps, REBASED_NOTE } from './rebase.ts';
export type { RebaseConflict, RebaseInputs, RebaseResult } from './rebase.ts';
export { planOpsSchema } from './schema.ts';
export { storageIssues } from './storage-rules.ts';
export type { StorageIssue } from './storage-rules.ts';
export { MAX_BATCH_OPS, OPS_VERSION, PLAN_OP_KINDS } from './types.ts';
export type * from './types.ts';
