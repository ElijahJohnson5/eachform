// Return after save (ADR-0039): the `done` of a lowered edit or create form. A form on a page
// opened from one other page (its parent, `page-parents.ts`) returns there by default and says
// what it saved; a plan's `afterSave` names another page or message, or (`false`) keeps the
// person on the form. Deterministic: a page without a parent and without `afterSave` lowers
// exactly as before.

import type { CollectionView, FeaturePlan, FormDone, PlanCollection } from '@eachform/protocol';

import { controlFor } from './controls.ts';
import { pageContextKeys, pageParents } from './page-parents.ts';

/** The first field the form asks for as plain text (the name of what it saves), if any. */
function nameField(view: CollectionView, collection: PlanCollection): string | undefined {
  for (const field of view.fields) {
    if (!('field' in field)) continue;
    const control = controlFor(collection.record.properties[field.field]);
    if (!('problem' in control) && control.kind === 'text') return field.field;
  }
  return undefined;
}

/**
 * What a form says after it saved when the plan sets no message: what it added or saved, named
 * by its first text field (`Added {equipment}`), or a plain sentence.
 */
export function defaultDoneMessage(view: CollectionView, collection: PlanCollection): string {
  const name = nameField(view, collection);
  if (view.kind === 'create') return name === undefined ? 'Added' : `Added {${name}}`;
  return name === undefined ? 'Changes saved' : `Saved {${name}}`;
}

/**
 * The `done` of the form `view` lowers to on page `pageId`, or `undefined` (stay on the form):
 * for edit and create views on a page with a parent, or with an `afterSave` naming a page.
 * The context carries the route context the target page reads, from this page's.
 */
export function formDone(
  view: CollectionView,
  collection: PlanCollection,
  pageId: string | undefined,
  plan: FeaturePlan | undefined,
): FormDone | undefined {
  if (plan === undefined || pageId === undefined) return undefined;
  if (view.kind !== 'edit' && view.kind !== 'create') return undefined;
  const after = view.afterSave;
  if (after === false) return undefined;
  const targetId = after?.page ?? pageParents(plan).get(pageId);
  const target = targetId === undefined ? undefined : plan.pages[targetId];
  if (target === undefined) return undefined;
  const keys = pageContextKeys(target);
  return {
    page: target.slug,
    ...(keys.length > 0
      ? { context: Object.fromEntries(keys.map((key) => [key, { bind: `slot.${key}` }])) }
      : {}),
    message: after?.message ?? defaultDoneMessage(view, collection),
  };
}
