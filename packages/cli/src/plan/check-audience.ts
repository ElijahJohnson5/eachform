/**
 * The plan checker's page audiences against the catalog's declared roles (ADR-0023):
 *
 * - `plan.audience.unknown_role`: an audience names a role the host does not describe (only when
 *   the catalog declares a role vocabulary). A page for an unknown role would never be shown to
 *   anyone, so this is an error with the declared roles as the alternative.
 * - `plan.audience.excluded` (warning): an audience names a declared role that the page surface's
 *   declared roles do not include. The host's own rule would not let those users open the page;
 *   an audience only narrows.
 *
 * Declared roles are descriptive: the host still decides access on every request, so a clean
 * check never means anyone is allowed.
 */

import type { CheckContext } from './check-support.ts';
import { list, pointerSegment } from './check-support.ts';

/** Every page audience of the plan. */
export function checkAudience(ctx: CheckContext): void {
  const { plan, report, catalog } = ctx;
  const declared = Object.keys(catalog.roles ?? {}).toSorted();
  for (const [pageId, page] of Object.entries(plan.pages)) {
    const roles = page?.audience?.roles;
    if (page === undefined || roles === undefined) continue;
    const surfaceRoles = ctx.capability(`pageSurface:${page.surface}`)?.roles;
    roles.forEach((role, index) => {
      const at = `/pages/${pointerSegment(pageId)}/audience/roles/${index}`;
      if (declared.length > 0 && !declared.includes(role)) {
        report(
          'plan.audience.unknown_role',
          at,
          `\`${role}\` is not a role of this app; its roles are ${list(declared)}`,
          `Name the users with one of the app's roles: ${describe(ctx, declared)}.`,
        );
        return;
      }
      if (surfaceRoles !== undefined && !surfaceRoles.includes(role)) {
        report(
          'plan.audience.excluded',
          at,
          `the app opens \`${page.surface}\` pages only for ${list(surfaceRoles)}, so \`${role}\` users would not see this page`,
          `Keep the audience within ${list(surfaceRoles)}, or ask the provider to admit \`${role}\` on this surface.`,
          'warning',
        );
      }
    });
  }
}

/** Declared roles with what each means, for an alternative. */
function describe(ctx: CheckContext, names: readonly string[]): string {
  return names
    .map((name) => `\`${name}\` (${ctx.catalog.roles?.[name]?.description ?? 'no description'})`)
    .join(', ');
}
