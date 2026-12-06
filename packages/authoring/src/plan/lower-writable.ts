// Writable anchors (ADR-0039): a list row's link to a form page that writes records anchored to
// that row (a job's "Check out equipment") is shown only on rows the host lets records be
// written about. The host declares it on the access class (`writable: { field: 'status', not:
// ['completed'] }`); the lowering wraps such a link in a `when` over the row's own field. Only a
// convenience: the host still decides every write. Without the metadata nothing changes.

import type {
  CapabilityCatalog,
  FeaturePlan,
  PlanLink,
  PlanView,
  ResourceView,
} from '@eachform/protocol';

import { bindingKind, isCollectionView, pageViews } from './binding.ts';

/** A JSON pointer's member path as dotted (`/items/id` → `items.id`). */
const dotted = (pointer: string): string => pointer.split('/').slice(1).join('.');

/** Whether `view`'s rows are `entity`s identified by their member `path`. */
function rowsName(
  catalog: CapabilityCatalog,
  view: ResourceView,
  path: string,
  entity: string,
): boolean {
  const capability = catalog.capabilities[`resource:${view.source.resource}`];
  const row = view.items === undefined || view.items === '' ? path : `${view.items}.${path}`;
  return (capability?.relationships ?? []).some(
    (relationship) =>
      relationship.type === 'names' &&
      relationship.entity === entity &&
      relationship.field !== undefined &&
      dotted(relationship.field) === row,
  );
}

/** Whether `view` is a form that writes a record (edit or create). */
const isForm = (view: PlanView): boolean =>
  isCollectionView(view) && (view.kind === 'create' || view.kind === 'edit');

/**
 * The `when` test that shows `link`, on a row of the resource list `view`, only where the host
 * lets its target page's form write; `undefined` when nothing limits it. Only for a target page
 * that is nothing but forms: a page that also shows records stays open for every row.
 */
export function writableTest(
  link: PlanLink,
  view: ResourceView,
  plan: FeaturePlan | undefined,
  catalog: CapabilityCatalog | undefined,
): unknown {
  const target = plan?.pages[link.page];
  if (target === undefined || catalog === undefined || catalog.catalogVersion !== 2) {
    return undefined;
  }
  const forms = pageViews(target, '').map(({ view: form }) => form);
  if (!forms.every(isForm)) return undefined;
  const classes = catalog.storage?.surfaces[target.surface]?.accessClasses ?? {};
  for (const form of forms) {
    if (!isCollectionView(form)) continue;
    const name = plan?.collections?.[form.collection]?.access;
    const access = name === undefined ? undefined : classes[name];
    const writable = access?.writable;
    if (access === undefined || writable === undefined) continue;
    const context = access.anchor.context;
    const anchor = context === undefined ? undefined : link.context?.[context];
    if (anchor === undefined) continue;
    const bound = bindingKind(anchor);
    if (bound.kind !== 'field' || !rowsName(catalog, view, bound.path, access.anchor.entity)) {
      continue;
    }
    const field = { bind: `item.${writable.field}` };
    const tests = writable.not.map((value) => ({ ne: [field, value] }));
    return tests.length === 1 ? tests[0] : { all: tests };
  }
  return undefined;
}
