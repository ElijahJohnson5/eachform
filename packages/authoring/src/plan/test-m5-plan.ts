// The M5 rehearsal's equipment checkouts (a list and a board on Equipment, a create page and a
// status page opened only from it), recorded verbatim from the owner's run, checked against the
// reference app's committed catalog and contract (test helper).
import { readFileSync } from 'node:fs';

import { digestJson } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';

import { checkPlan } from './check.ts';
import type { PlanDiagnostic } from './check.ts';

const eachform = new URL('../../../../apps/reference-field-service/eachform/', import.meta.url);
const readJson = (url: URL): unknown => JSON.parse(readFileSync(url, 'utf8'));

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The reference app's committed catalog and contract, read fresh (tests may change them). */
export function host(): { catalog: Record<string, unknown>; contract: unknown } {
  const catalog = readJson(new URL('contracts/fieldservice.catalog.json', eachform));
  if (!isObject(catalog)) throw new Error('not a catalog');
  return { catalog, contract: readJson(new URL('contracts/fieldservice.contract.json', eachform)) };
}

/** The recorded plan with its pins (of the owner's run) set to `catalog` and `contract`. */
export function m5Plan(catalog: unknown, contract: unknown): Record<string, unknown> {
  const plan = readJson(new URL('regressions/m5-equipment-checkouts.plan.json', import.meta.url));
  if (!isObject(plan) || !isObject(plan['pages'])) throw new Error('not a plan');
  plan['pins'] = { catalog: digestJson(catalog), contract: digestJson(contract) };
  return plan;
}

/** The plan's pages, to change in a test. */
export function pagesOf(plan: Record<string, unknown>): Record<string, unknown> {
  const pages = plan['pages'];
  if (!isObject(pages)) throw new Error('no pages');
  return pages;
}

/** The first view of page `id`, to change in a test. */
export function viewOf(plan: Record<string, unknown>, id: string, at = 0): Record<string, unknown> {
  const found = pagesOf(plan)[id];
  const view: unknown =
    isObject(found) && Array.isArray(found['views']) ? found['views'][at] : null;
  if (!isObject(view)) throw new Error(`no view ${String(at)} on ${id}`);
  return view;
}

/** A catalog `checkPlan` accepted (it validates the catalog first). */
function isCatalog(value: unknown): value is CapabilityCatalog {
  return isObject(value) && isObject(value['capabilities']);
}

/** Checks `plan`: the checked plan, or the diagnostics. */
export function check(
  plan: unknown,
  catalog: unknown,
  contract: unknown,
): { plan: FeaturePlan; catalog: CapabilityCatalog } | { problems: readonly PlanDiagnostic[] } {
  const result = checkPlan({ plan, catalog, contract });
  if (!result.ok || !result.plan) return { problems: result.diagnostics };
  if (!isCatalog(catalog)) throw new Error('not a catalog');
  return { plan: result.plan, catalog };
}

/** The recorded plan, checked after `edit`; a test failure when it has errors. */
export function checked(edit: (pages: Record<string, unknown>) => void = () => undefined): {
  plan: FeaturePlan;
  catalog: CapabilityCatalog;
} {
  const { catalog, contract } = host();
  const plan = m5Plan(catalog, contract);
  edit(pagesOf(plan));
  const result = check(plan, catalog, contract);
  if ('problems' in result) {
    throw new Error(`plan has errors: ${result.problems.map((d) => d.code).join(', ')}`);
  }
  return result;
}

/** A page of the plan, or a test failure. */
export function page(plan: FeaturePlan, id: string): NonNullable<FeaturePlan['pages'][string]> {
  const found = plan.pages[id];
  if (found === undefined) throw new Error(`no page ${id}`);
  return found;
}
