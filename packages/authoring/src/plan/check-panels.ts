/**
 * The plan checker's panels (`panels.ts`): a page on a host slot has no navigation and no
 * audience, at most one panel per slot, and only views that show. Codes:
 *
 * - `plan.panel.navigation`: a panel is not in the navigation (it has no route)
 * - `plan.panel.audience`: a panel has no audience of its own (the host page decides who sees it)
 * - `plan.panel.slot_taken`: another page of the plan is already the panel in that slot
 * - `plan.panel.region`: the slot is a replaceable region (ADR-0031): its layout shows the
 *   feature's views (`regions`), not a panel
 * - `plan.panel.view_kind`: a panel shows lists, resource views and summaries only
 * - `plan.link.panel` (`check-links.ts`): nothing links to a panel
 */

import type { FeaturePlan } from '@eachform/protocol';

import type { PageView } from './binding.ts';
import type { CheckContext } from './check-support.ts';
import { panelShows } from './panels.ts';

type PlanPage = NonNullable<FeaturePlan['pages'][string]>;

/**
 * Checks one panel page at `at`. `slots` maps each slot to the first page placed in it, across
 * the plan's pages (the manifest holds one tree per slot).
 */
export function checkPanelPage(
  ctx: CheckContext,
  pageId: string,
  page: PlanPage,
  views: readonly PageView[],
  at: string,
  slots: Map<string, string>,
): void {
  const { report } = ctx;
  if (page.navigation) {
    report(
      'plan.panel.navigation',
      `${at}/navigation`,
      `\`${page.surface}\` is a place on a page of the app, so a panel there is not in the navigation`,
      'Remove navigation from the panel. To list it in the menu, add a page on a page surface and link to it from the panel.',
    );
  }
  if (page.audience) {
    report(
      'plan.panel.audience',
      `${at}/audience`,
      'a panel shows to whoever may see the page it is on; it has no audience of its own',
      'Remove audience from the panel, and give the pages it links to an audience instead.',
    );
  }
  const slot = ctx.catalog.capabilities[`slot:${page.surface}`];
  const region = slot?.relationships.some((relationship) => relationship.type === 'places');
  const taken = slots.get(page.surface);
  if (region) {
    report(
      'plan.panel.region',
      `${at}/surface`,
      `\`${page.surface}\` is a part of a page people rearrange, so its layout shows the feature's views, not a panel`,
      `Remove the page and add its view to the layout in regions["${page.surface}"].`,
    );
  } else if (taken !== undefined) {
    report(
      'plan.panel.slot_taken',
      `${at}/surface`,
      `page \`${taken}\` is already this feature's panel in \`${page.surface}\``,
      'Put both views on that one panel, or link from it to a page.',
    );
  } else {
    slots.set(page.surface, pageId);
  }
  for (const { view, pointer } of views) {
    if (panelShows(view)) continue;
    report(
      'plan.panel.view_kind',
      `${pointer}/kind`,
      `a panel only shows: a ${view.kind} view belongs on a page of its own`,
      'Use a list, a resource view or a summary in the panel, and link from it to a page with the form or board.',
    );
  }
}
