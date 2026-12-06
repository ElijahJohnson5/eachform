/**
 * Changelog words for panels on host pages (ADR-0040): a plan page whose surface is a slot of the
 * contract shows in that slot on a page of the app. The slot is named as the provider's contract
 * describes it ("the sidebar of the job details page"), never by its id.
 */

import type { FeaturePlan } from '@eachform/protocol';

/** The contract's entry for slot `name`, if it declares one. */
function slotEntry(contract: unknown, name: string): object | undefined {
  const slots =
    typeof contract === 'object' && contract !== null ? Reflect.get(contract, 'slots') : undefined;
  if (typeof slots !== 'object' || slots === null || !Object.hasOwn(slots, name)) return undefined;
  const entry: unknown = Reflect.get(slots, name);
  return typeof entry === 'object' && entry !== null ? entry : undefined;
}

/** Whether `surface` is a slot of the contract (a page on it is a panel there). */
export function isSlot(contract: unknown, surface: string): boolean {
  return slotEntry(contract, surface) !== undefined;
}

/**
 * A slot as people know it: the first sentence of its contract description, lowercased and with
 * an article ("the sidebar of the job details page"); "a page of the app" when it has none.
 */
export function slotWords(contract: unknown, name: string): string {
  const entry = slotEntry(contract, name);
  const description = entry === undefined ? undefined : Reflect.get(entry, 'description');
  if (typeof description !== 'string') return 'a page of the app';
  const first = (description.split('. ')[0] ?? '').replace(/\.$/, '').trim();
  if (first === '') return 'a page of the app';
  const lowered = `${first.charAt(0).toLowerCase()}${first.slice(1)}`;
  return /^(the|a|an) /.test(lowered) ? lowered : `the ${lowered}`;
}

/** Host resources and actions a plan names anywhere (`resource` and `action` members). */
function capabilitiesNamed(value: unknown, out: Set<string>): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) capabilitiesNamed(item, out);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, member] of Object.entries(value)) {
      if ((key === 'resource' || key === 'action') && typeof member === 'string') out.add(member);
      else capabilitiesNamed(member, out);
    }
  }
  return out;
}

/** Whether a resource or action the plan names needs `permission` by itself. */
function usedCapabilityNeeds(contract: unknown, plan: FeaturePlan, permission: string): boolean {
  if (typeof contract !== 'object' || contract === null) return false;
  for (const name of capabilitiesNamed(plan.pages, new Set())) {
    for (const kind of ['resources', 'actions']) {
      const entries: unknown = Reflect.get(contract, kind);
      if (typeof entries !== 'object' || entries === null || !Object.hasOwn(entries, name))
        continue;
      const entry: unknown = Reflect.get(entries, name);
      const permissions =
        typeof entry === 'object' && entry !== null ? Reflect.get(entry, 'permissions') : undefined;
      if (Array.isArray(permissions) && permissions.includes(permission)) return true;
    }
  }
  return false;
}

/**
 * The slot a panel of `plan` is in that alone needs `permission`, if one does: why a plan that
 * only shows records still asks for it (a slot states every scope any panel in it may use, so
 * the provider's own panels there set what every panel there requests).
 */
export function slotNeeding(
  contract: unknown,
  plan: FeaturePlan | undefined,
  permission: string,
): string | undefined {
  if (plan === undefined || usedCapabilityNeeds(contract, plan, permission)) return undefined;
  for (const page of Object.values(plan.pages)) {
    if (page === undefined) continue;
    const entry = slotEntry(contract, page.surface);
    const permissions = entry === undefined ? undefined : Reflect.get(entry, 'permissions');
    if (Array.isArray(permissions) && permissions.includes(permission)) return page.surface;
  }
  return undefined;
}
