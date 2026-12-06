/**
 * Where an edit or create form goes after it saved (ADR-0039), `afterSave`:
 *
 * - `plan.after_save.page`: `page` is not another page of the plan on the same page surface, or
 *   the form is on a panel (a panel's forms stay where they are)
 * - `plan.after_save.no_parent`: an object without `page` on a page that has no parent (a page
 *   opened only from one other page), so there is nowhere to return to by default
 * - `plan.after_save.message_field`: the message names `{field}` that the form does not ask for
 *
 * `afterSave` on another view kind is `plan.view.members`.
 */

import { messageFields } from '@eachform/protocol';
import type { CollectionView } from '@eachform/protocol';

import type { CheckContext, PageScope } from './check-support.ts';
import { list } from './check-support.ts';
import { pageParents } from './page-parents.ts';
import { isPanelSurface } from './panels.ts';

/** The fields an edit or create view asks for. */
function editedFields(view: CollectionView): string[] {
  return view.fields.flatMap((field) => ('field' in field ? [field.field] : []));
}

/** Checks the `afterSave` of an edit or create view at `vat` on `page`. */
export function checkAfterSave(
  ctx: CheckContext,
  view: CollectionView,
  vat: string,
  page: PageScope,
): void {
  const after = view.afterSave;
  if (after === undefined || after === false) return;
  const at = `${vat}/afterSave`;
  if (isPanelSurface(ctx.catalog, page.surface)) {
    ctx.report(
      'plan.after_save.page',
      at,
      'a form on a panel stays on the host page after it saved',
      'Remove `afterSave`, or move the form to a feature page.',
    );
    return;
  }
  if (after.page === undefined) {
    if (!pageParents(ctx.plan).has(page.pageId)) {
      ctx.report(
        'plan.after_save.no_parent',
        at,
        'the page is not opened from one other page, so the form has no page to return to',
        'Name the page to return to in `page`, or remove `afterSave` to stay on the form.',
      );
    }
  } else {
    const target = ctx.plan.pages[after.page];
    if (target === undefined || after.page === page.pageId || target.surface !== page.surface) {
      const others = Object.entries(ctx.plan.pages)
        .filter(([id, other]) => id !== page.pageId && other?.surface === page.surface)
        .map(([id]) => id)
        .toSorted();
      ctx.report(
        'plan.after_save.page',
        `${at}/page`,
        `\`${after.page}\` is not another page of this feature on \`${page.surface}\``,
        `Return to one of ${list(others)}, or remove \`page\` to return to the page it was opened from.`,
      );
    }
  }
  if (after.message === undefined) return;
  const fields = editedFields(view);
  for (const name of messageFields(after.message)) {
    if (fields.includes(name)) continue;
    ctx.report(
      'plan.after_save.message_field',
      `${at}/message`,
      `the message names \`{${name}}\`, which the form does not ask for`,
      `Name one of the form's fields (${list(fields)}), or write the message without it.`,
    );
  }
}
