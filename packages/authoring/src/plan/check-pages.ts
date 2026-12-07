/**
 * The plan checker's pages (ADR-0015, ADR-0016): each page has its own slug and an authorable
 * surface (whose own permissions it needs, possibly none; each view adds those of what it reads
 * and calls, as the runtime checks them per page), navigation only where the surface has it and
 * only when no view reads the route context, view ids where a page has several views, and at
 * most the forms a page holds. Each view is checked by its kind: `check-resource-views.ts`,
 * `check-collection-views.ts`, `check-summary-views.ts` or `check-board-views.ts`.
 */

import type { FeaturePlan } from '@eachform/protocol';

import {
  isBoardView,
  isCollectionView,
  isResourceView,
  isSummaryView,
  pageViews,
} from './binding.ts';
import type { PageView } from './binding.ts';
import { MAX_BOARDS_PER_PAGE, checkBoardView } from './check-board-views.ts';
import { checkCollectionView } from './check-collection-views.ts';
import { checkPanelPage } from './check-panels.ts';
import { checkResourceView } from './check-resource-views.ts';
import { checkSummaryView } from './check-summary-views.ts';
import type { CheckContext, PageScope } from './check-support.ts';
import { list, pointerSegment } from './check-support.ts';
import { isPanelSurface } from './panels.ts';
import { propertyNames } from './schema-types.ts';

type PlanPage = NonNullable<FeaturePlan['pages'][string]>;

/** Every page of the plan, in order, with its views. */
export function checkPages(ctx: CheckContext): void {
  const { plan, report, storage } = ctx;
  const slugs = new Map<string, string>();
  const slots = new Map<string, string>();
  for (const [pageId, page] of Object.entries(plan.pages)) {
    if (page === undefined) continue;
    const at = `/pages/${pointerSegment(pageId)}`;
    const previous = slugs.get(page.slug);
    if (previous !== undefined) {
      report(
        'plan.page.slug_conflict',
        `${at}/slug`,
        `slug \`${page.slug}\` is already used by page \`${previous}\``,
        'Give every page its own slug.',
      );
    }
    slugs.set(page.slug, pageId);

    // The surface: a page surface, or a host slot the page is a panel in (`panels.ts`).
    const panel = isPanelSurface(ctx.catalog, page.surface);
    const surfaceId = `${panel ? 'slot' : 'pageSurface'}:${page.surface}`;
    const surface = ctx.capability(surfaceId);
    if (!surface?.authorable) {
      const what = panel ? 'slot' : 'page surface';
      const authorableSlots = ctx.authorable('slot');
      report(
        'plan.capability.unavailable',
        `${at}/surface`,
        surface
          ? `${what} \`${page.surface}\` is not authorable${ctx.reasonFor(surfaceId)}`
          : `page surface \`${page.surface}\` is not in the catalog`,
        `Use an authorable page surface: ${list(ctx.authorable('pageSurface'))}${
          authorableSlots.length > 0
            ? `, or put a panel in an authorable slot: ${list(authorableSlots)}`
            : ''
        }.`,
      );
    } else {
      for (const permission of surface.permissions) ctx.need(permission, `${at}/surface`);
    }
    // An unusable surface is reported once, not again for every context binding.
    const contextSchema = surface?.authorable ? ctx.schemaOf(surface, 'context') : undefined;
    const contextFields = propertyNames(contextSchema);

    // Navigation (a panel's is refused with the other panel rules).
    if (page.navigation && !panel) {
      const navigation = ctx.capability(`navigation:${page.surface}`);
      if (!navigation?.authorable) {
        report(
          'plan.navigation.unsupported',
          `${at}/navigation`,
          `page surface \`${page.surface}\` has no authorable navigation placement`,
          'Remove navigation and link to the page from an existing place, or use a surface with navigation.',
        );
      }
    }

    const views = pageViews(page, at);
    checkViewIds(ctx, views);
    checkForms(ctx, views, at);
    checkBoards(ctx, views, at);
    if (panel) checkPanelPage(ctx, pageId, page, views, at, slots);

    const scope: PageScope = {
      pageId,
      pointer: at,
      surface: page.surface,
      surfaceAuthorable: surface?.authorable === true,
      contextSchema,
      contextFields,
      support: storage?.surfaces[page.surface],
      storage,
      usesContext: false,
    };
    for (const { view, pointer } of views) {
      if (isResourceView(view)) {
        checkResourceView(ctx, view, pointer, scope, surface);
      } else if (isSummaryView(view)) {
        checkSummaryView(ctx, view, pointer, scope);
      } else if (isBoardView(view)) {
        checkBoardView(ctx, view, pointer, scope);
      } else {
        checkCollectionView(ctx, view, pointer, scope);
      }
    }
    if (!panel) checkNavigationContext(ctx, page, scope);
  }
}

/** View ids: required in `views`, unique per page (they are data keys and form ids). */
function checkViewIds(ctx: CheckContext, views: readonly PageView[]): void {
  const ids = new Set<string>();
  for (const { view, pointer, index } of views) {
    if (index === undefined) continue;
    if (view.id === undefined) {
      ctx.report(
        'plan.view.id',
        pointer,
        'a view in `views` needs an `id` (its data key and form id)',
        'Give every view in `views` a stable id, e.g. "items" or "add".',
      );
    } else if (ids.has(view.id)) {
      ctx.report(
        'plan.view.id',
        `${pointer}/id`,
        `view id \`${view.id}\` is used twice on this page`,
        'Give every view of a page its own id.',
      );
    } else {
      ids.add(view.id);
    }
  }
}

/** At most two boards on a page (a page's UI tree holds at most two, ADR-0038). */
function checkBoards(ctx: CheckContext, views: readonly PageView[], at: string): void {
  const boards = views.filter(({ view }) => isBoardView(view)).length;
  if (boards > MAX_BOARDS_PER_PAGE) {
    ctx.report(
      'plan.board.limit',
      `${at}/views`,
      `the page has ${boards} boards; a page shows at most ${MAX_BOARDS_PER_PAGE}`,
      'Put the other boards on their own pages and link to them.',
    );
  }
}

/** The forms (edit, create and action views) a page holds. */
function checkForms(ctx: CheckContext, views: readonly PageView[], at: string): void {
  const forms = views.filter(
    ({ view }) => isCollectionView(view) && ['edit', 'create', 'action'].includes(view.kind),
  ).length;
  const maxForms = ctx.storage?.limits['formsPerPage'] ?? 4;
  if (forms > maxForms) {
    ctx.report(
      'plan.view.forms',
      `${at}/views`,
      `the page has ${forms} edit, create or action views; a page holds at most ${maxForms} forms`,
      'Split the forms over several pages and link them.',
    );
  }
}

/** A navigation entry opens the page without route context, so no view may read it. */
function checkNavigationContext(ctx: CheckContext, page: PlanPage, scope: PageScope): void {
  if (page.navigation && scope.usesContext) {
    ctx.report(
      'plan.navigation.requires_context',
      `${scope.pointer}/navigation`,
      'a navigation entry opens the page without route context, but its source reads the context',
      'Remove navigation from this page, or bind its inputs to literals.',
    );
  }
}
