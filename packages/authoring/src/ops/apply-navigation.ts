/**
 * Applying `arrangeMenu` (ADR-0041): sets the feature's whole profile of one host menu (its
 * links in order, groups, new names and hidden links), or with `profile: null` drops it, so the
 * menu shows the app's usual order again. The checker (`check-navigation.ts`) decides whether
 * the profile fits the menu; here only a drop of a profile the draft does not have fails.
 */

import type { FeaturePlan } from '@eachform/protocol';

import { choices, missing } from './failures.ts';
import type { OpFailure } from './failures.ts';
import type { ArrangeMenuOp } from './types.ts';

export function arrangeMenu(plan: FeaturePlan, op: ArrangeMenuOp): OpFailure | undefined {
  const menus = plan.navigation ?? {};
  if (op.profile !== null) {
    plan.navigation = { ...menus, [op.menu]: structuredClone(op.profile) };
    return undefined;
  }
  if (!Object.hasOwn(menus, op.menu)) {
    return missing(
      'menu',
      `the draft does not arrange \`${op.menu}\``,
      `Address a menu the draft arranges: ${choices(Object.keys(menus))}.`,
    );
  }
  const { [op.menu]: _dropped, ...rest } = menus;
  if (Object.keys(rest).length === 0) delete plan.navigation;
  else plan.navigation = rest;
  return undefined;
}
