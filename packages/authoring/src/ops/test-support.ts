// Shared fixtures for the plan-operation tests (not exported from the package): the reference
// app's catalog, contract and plans, normalized, and helpers that apply and check a batch.
import { canonicalize, digestJson } from '@eachform/protocol';
import type { FeaturePlan, PlanPage } from '@eachform/protocol';
import { expect } from 'vitest';

import { catalog, contract, plans } from '../test-fixtures.ts';
import { applyOps } from './apply.ts';
import { blankPlan } from './blank.ts';
import { invertOps } from './invert.ts';
import { normalizePlan } from './normalize.ts';
import type { ApplyResult, PlanOp } from './types.ts';

export { catalog, contract };

/** Reference plan `index` (they pass the checker: reference-plans.test.ts). */
function reference(index: number): FeaturePlan {
  const plan = plans[index];
  if (plan === undefined) throw new Error(`no reference plan ${index}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked plans (reference-plans.test.ts)
  return plan as FeaturePlan;
}

/** Equipment management (one collection, four pages), as installed. */
export const equipment: FeaturePlan = normalizePlan(reference(0));
/** Customer issue tracking (an action view with steps), as installed. */
export const issues: FeaturePlan = normalizePlan(reference(1));
/** Scheduled jobs: resource views only, single `view` pages (not normalized). */
export const scheduledRaw: FeaturePlan = reference(2);
export const pins: { readonly catalog: string; readonly contract: string } = {
  catalog: digestJson(catalog),
  contract: digestJson(contract),
};
export const blank: FeaturePlan = blankPlan('my-feature', pins);

/** The demo's "out of service" page: a single `view` (normalized to view `view`). */
export const outOfService: PlanPage = {
  surface: 'custom.page',
  slug: 'equipment-out-of-service',
  title: 'Out-of-service equipment',
  navigation: { label: 'Out-of-service equipment', order: 22 },
  audience: { roles: ['supervisor'] },
  view: {
    kind: 'list',
    collection: 'equipment',
    where: { status: { const: 'out_of_service' } },
    fields: [
      { label: 'Name', value: { field: 'name' } },
      { label: 'Serial', value: { field: 'serial' } },
      { label: 'Job', value: { field: 'jobId' } },
      { label: 'Notes', value: { field: 'notes' } },
    ],
    links: [{ label: 'Edit', page: 'equipment-edit', context: { recordId: { record: 'id' } } }],
  },
};

/** Applies `ops` to `plan`; `published` is the published revision (default: never published). */
export function apply(
  plan: FeaturePlan,
  ops: readonly PlanOp[],
  published: FeaturePlan | null = null,
): ApplyResult {
  return applyOps(plan, ops, { catalog, contract, published });
}

/** Applies `ops`, expects success, and returns the result. */
export function applied(
  plan: FeaturePlan,
  ops: readonly PlanOp[],
  published: FeaturePlan | null = null,
): ApplyResult {
  const result = apply(plan, ops, published);
  expect(result.problems.filter((problem) => problem.severity === 'error')).toEqual([]);
  expect(result.ok).toBe(true);
  return result;
}

export const same = (a: unknown, b: unknown): boolean => canonicalize(a) === canonicalize(b);

/** Applies `ops` and their inverse, expecting both to pass the checker and to restore `plan`. */
export function roundTrip(
  plan: FeaturePlan,
  ops: readonly PlanOp[],
  published: FeaturePlan | null = null,
): { readonly forward: ApplyResult; readonly inverse: readonly PlanOp[] } {
  const forward = applied(plan, ops, published);
  const inverse = invertOps(plan, ops);
  const back = applied(forward.plan, inverse, published);
  expect(canonicalize(back.plan)).toBe(canonicalize(normalizePlan(plan)));
  return { forward, inverse };
}

/** The texts of a result's changelog. */
export const lines = (result: ApplyResult): string[] => result.changelog.map((line) => line.text);

/** The error codes of a result, with the operation each is attributed to. */
export const errors = (result: ApplyResult): string[] =>
  result.problems
    .filter((problem) => problem.severity === 'error')
    .map((problem) => `${problem.op ?? '-'} ${problem.code}`);
