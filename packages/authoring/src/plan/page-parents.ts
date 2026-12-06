// Which page a page belongs under (ADR-0039). A page that is not in the navigation and is opened
// only through links from one other page (a create form opened from a list, a record's edit page
// opened from a board) has that page as its parent: the manifest says so, the host nests its URL
// under the parent's and shows breadcrumbs back to it, and its forms return there after a save.
// Deterministic and derived from the plan alone; a plan without links lowers exactly as before.

import type { FeaturePlan } from '@eachform/protocol';

type PlanPage = NonNullable<FeaturePlan['pages'][string]>;

/** Every page id `value` links to (any object with a `page` that names a page of the plan). */
function linkTargets(value: unknown, pages: FeaturePlan['pages'], out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) linkTargets(item, pages, out);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  const page: unknown = 'page' in value ? value.page : undefined;
  if (typeof page === 'string' && Object.hasOwn(pages, page)) out.add(page);
  for (const child of Object.values(value)) linkTargets(child, pages, out);
}

/** Page id -> its parent's page id, for the pages that have one. */
export function pageParents(plan: FeaturePlan): ReadonlyMap<string, string> {
  const linkedFrom = new Map<string, Set<string>>();
  for (const [id, page] of Object.entries(plan.pages)) {
    if (page === undefined) continue;
    const targets = new Set<string>();
    linkTargets(page.views ?? page.view, plan.pages, targets);
    for (const target of targets) {
      if (target === id) continue;
      const sources = linkedFrom.get(target) ?? new Set<string>();
      sources.add(id);
      linkedFrom.set(target, sources);
    }
  }
  const candidates = new Map<string, string>();
  for (const [id, sources] of linkedFrom) {
    const page = plan.pages[id];
    const [parent] = sources;
    if (page === undefined || page.navigation !== undefined || sources.size !== 1) continue;
    if (parent === undefined || plan.pages[parent]?.surface !== page.surface) continue;
    candidates.set(id, parent);
  }
  // A page that already links to its parent has its way back; pages that lead to each other
  // (neither in the navigation) have no parent: following parents always ends at a top page.
  const parents = new Map<string, string>();
  for (const [id, parent] of candidates) {
    if (linkedFrom.get(parent)?.has(id) === true) continue;
    const seen = new Set([id]);
    let up: string | undefined = parent;
    while (up !== undefined && !seen.has(up)) {
      seen.add(up);
      up = candidates.get(up);
    }
    if (up === undefined) parents.set(id, parent);
  }
  return parents;
}

/** The page context keys `value` reads (`{ context: 'jobId' }` bindings). */
function contextKeys(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) contextKeys(item, out);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  const entries = Object.entries(value);
  const [only] = entries;
  if (entries.length === 1 && only !== undefined && only[0] === 'context') {
    if (typeof only[1] === 'string') out.add(only[1]);
    return;
  }
  for (const [, child] of entries) contextKeys(child, out);
}

/** The route-context keys `page` reads, sorted. */
export function pageContextKeys(page: PlanPage): string[] {
  const keys = new Set<string>();
  contextKeys(page.views ?? page.view, keys);
  return [...keys].toSorted();
}
