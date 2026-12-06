/**
 * The plan checker's views over the plan's own collections (ADR-0016): the collection is the
 * plan's own, its access class is offered on the page's surface and allows what the view kind
 * needs, the view has only the members its kind takes, a detail, edit or action view reads the
 * record id from the surface's record context, a list filters by equality on indexed fields, and
 * a create's anchor comes from the route context. Then the fields (`check-collection-fields.ts`)
 * or, for an action view, its steps and inputs (`action-view.ts`).
 */

import type {
  AccessClass,
  BoardView,
  CollectionView,
  PlanBinding,
  PlanCollection,
  SummaryView,
} from '@eachform/protocol';

import { checkActionView } from './action-view.ts';
import { bindingKind, viewOperations } from './binding.ts';
import { checkAfterSave } from './check-after-save.ts';
import { checkCollectionFields } from './check-collection-fields.ts';
import type { CollectionViewScope } from './check-collection-fields.ts';
import { checkSort } from './check-kinds.ts';
import type { CheckContext, PageScope } from './check-support.ts';
import { checkLiteral, list, pointerSegment } from './check-support.ts';
import { fits, schemaAt, typesOf } from './schema-types.ts';

/** The members each collection view kind takes (besides `fields`, `title` and `id`). */
const ALLOWED_MEMBERS: Readonly<Record<CollectionView['kind'], readonly string[]>> = {
  list: ['where', 'limit', 'sort', 'links'],
  detail: ['record', 'links'],
  edit: ['record', 'links', 'submitLabel', 'afterSave'],
  create: ['anchor', 'set', 'links', 'submitLabel', 'afterSave'],
  action: ['record', 'submitLabel', 'steps'],
};

/** The optional members of collection views, in the order they are checked. */
const MEMBERS = [
  'where',
  'limit',
  'sort',
  'record',
  'anchor',
  'set',
  'links',
  'submitLabel',
  'afterSave',
  'steps',
] as const;

/** A view over one of the plan's collections (ADR-0016), at `vat`. */
export function checkCollectionView(
  ctx: CheckContext,
  view: CollectionView,
  vat: string,
  page: PageScope,
): void {
  const collection = viewCollection(ctx, view, vat);
  if (collection === undefined) return;
  ctx.usedCollections.add(view.collection);
  const access = checkAccess(ctx, view, vat, page, collection);
  checkMembers(ctx, view, vat);

  const contextField = routeContextField(ctx, page);
  const scope: CollectionViewScope = { ctx, view, vat, page, collection, contextField };

  if (view.kind === 'detail' || view.kind === 'edit' || view.kind === 'action') {
    checkRecordContext(scope);
  }
  if (view.kind === 'list') {
    checkListQuery(scope, access);
    checkSort(scope);
  }
  if (view.kind === 'create') checkCreateAnchor(scope, access);
  if (view.kind === 'edit' || view.kind === 'create') checkAfterSave(ctx, view, vat, page);

  if (view.kind === 'action') {
    checkActionView({
      view,
      pointer: vat,
      collection,
      access,
      surface: page.surface,
      catalog: ctx.catalog,
      report: ctx.report,
      need: ctx.need,
      contextField,
      contextSchema: page.contextSchema,
    });
    return;
  }
  checkCollectionFields(scope);
}

/** A route-context binding of `page`: the field exists; returns its schema. */
export function routeContextField(
  ctx: CheckContext,
  page: PageScope,
): (path: string, at: string) => unknown {
  return (path, at) => {
    page.usesContext = true;
    if (page.contextSchema === undefined) return undefined;
    const field = schemaAt(page.contextSchema, path);
    if (!field) {
      ctx.report(
        'plan.context.unsupported',
        `${at}/context`,
        `page surface \`${page.surface}\` has no route context field \`${path}\``,
        `Use one of its context fields: ${list(page.contextFields)}.`,
      );
    }
    return field;
  };
}

/** The plan's own collection the view names, or undefined (reported) when it is not one. */
export function viewCollection(
  ctx: CheckContext,
  view: CollectionView | SummaryView | BoardView,
  vat: string,
): PlanCollection | undefined {
  const declared = ctx.collectionNames;
  if (view.collection.includes('/')) {
    ctx.report(
      'plan.collection.foreign',
      `${vat}/collection`,
      `\`${view.collection}\` names another feature's collection; a plan may only use its own collections`,
      `Use one of this plan's collections (${list(declared)}), or declare the data this feature needs under collections. Feature-to-feature record access is not supported.`,
    );
    return undefined;
  }
  const collection = ctx.collections[view.collection];
  if (collection === undefined) {
    ctx.report(
      'plan.collection.unknown',
      `${vat}/collection`,
      `the plan declares no collection \`${view.collection}\` (a plan may only use its own collections)`,
      declared.length > 0
        ? `Use one of this plan's collections: ${list(declared)}, or declare it under collections.`
        : `Declare \`${view.collection}\` under collections, with its record schema, indexes, access class and anchor.`,
    );
  }
  return collection;
}

/** The access class on this page's surface, and the operations the view needs. */
export function checkAccess(
  ctx: CheckContext,
  view: CollectionView | SummaryView | BoardView,
  vat: string,
  page: PageScope,
  collection: PlanCollection,
): AccessClass | undefined {
  const access = page.support?.accessClasses[collection.access];
  if (page.storage !== undefined && page.surfaceAuthorable && access === undefined) {
    ctx.report(
      'plan.access.unavailable',
      `${vat}/collection`,
      `page surface \`${page.surface}\` does not offer access class \`${collection.access}\``,
      `Place the page on a surface that offers \`${collection.access}\`, or use one of this surface's classes: ${list(Object.keys(page.support?.accessClasses ?? {}).toSorted())}.`,
    );
  }
  if (access) {
    const missing = viewOperations(view.kind).filter((op) => !access.operations.includes(op));
    if (missing.length > 0) {
      const kinds = (['list', 'detail', 'edit', 'create'] as const).filter((kind) =>
        viewOperations(kind).every((op) => access.operations.includes(op)),
      );
      ctx.report(
        'plan.access.operation',
        `${vat}/kind`,
        `a ${view.kind} view needs ${missing.map((op) => `\`${op}\``).join(' and ')}, which access class \`${collection.access}\` does not allow on \`${page.surface}\``,
        `Use a view kind the class allows (${list(kinds)}); it allows ${list([...access.operations])}.`,
      );
    }
  }
  return access;
}

/** Members by kind. */
function checkMembers(ctx: CheckContext, view: CollectionView, vat: string): void {
  const allowed = ALLOWED_MEMBERS[view.kind];
  for (const member of MEMBERS) {
    if (view[member] !== undefined && !allowed.includes(member)) {
      ctx.report(
        'plan.view.members',
        `${vat}/${member}`,
        `a ${view.kind} view has no \`${member}\``,
        `Remove it; a ${view.kind} view takes ${list([...allowed, 'fields', 'title', 'id'])}.`,
      );
    }
  }
}

/** The record a detail, edit or action view shows: by id from the surface's record context. */
function checkRecordContext({ ctx, view, vat, page, contextField }: CollectionViewScope): void {
  const recordContext = page.support?.recordContext;
  const alternative =
    recordContext === undefined
      ? `Page surface \`${page.surface}\` passes no record id; show records in a list view instead.`
      : `Bind record to { "context": "${recordContext}" }.`;
  if (view.record === undefined) {
    ctx.report(
      'plan.view.record_context',
      vat,
      `a ${view.kind} view needs \`record\`: the route context field holding the record id`,
      alternative,
    );
    return;
  }
  const bound = bindingKind(view.record);
  if (bound.kind !== 'context' || bound.path !== recordContext) {
    ctx.report(
      'plan.view.record_context',
      `${vat}/record`,
      `the record id must come from the surface's record context${recordContext === undefined ? ', which this surface does not have' : ` \`${recordContext}\``}`,
      alternative,
    );
  } else {
    contextField(bound.path, `${vat}/record`);
  }
}

/** A list's query: equality on indexed fields from literals or the route context. */
function checkListQuery(scope: CollectionViewScope, access: AccessClass | undefined): void {
  checkQueryWhere(scope, scope.view, access);
}

/** What {@link checkQueryWhere} needs of a view's scope. */
export type WhereScope = Pick<
  CollectionViewScope,
  'ctx' | 'vat' | 'page' | 'collection' | 'contextField'
>;

/**
 * A query's `where` (a list's or a summary's): equality on indexed fields from literals or the
 * route context, the anchor only from the context field naming it.
 */
export function checkQueryWhere(
  scope: WhereScope,
  view: {
    readonly collection: string;
    readonly where?: Readonly<Record<string, PlanBinding | undefined>> | undefined;
  },
  access: AccessClass | undefined,
): void {
  const { ctx, vat, collection, contextField } = scope;
  const { report } = ctx;
  const record = collection.record;
  const anchorField = collection.anchor.field;
  for (const [field, binding] of Object.entries(view.where ?? {})) {
    if (binding === undefined) continue;
    const at = `${vat}/where/${pointerSegment(field)}`;
    const property = record.properties[field];
    if (property === undefined) {
      report(
        'plan.field.unknown',
        at,
        `collection \`${view.collection}\` has no field \`${field}\``,
        `Filter on one of its indexed fields: ${list(collection.indexes)}.`,
      );
      continue;
    }
    if (!collection.indexes.includes(field)) {
      report(
        'plan.query.not_indexed',
        at,
        `field \`${field}\` of collection \`${view.collection}\` is not indexed; lists filter by equality on indexes only`,
        `Filter on an indexed field (${list(collection.indexes)}), or add \`${field}\` to the collection's indexes.`,
      );
    }
    const bound = bindingKind(binding);
    if (bound.kind === 'const') {
      checkLiteral(bound.value, property, property, at, `field \`${field}\``, report);
    } else if (bound.kind === 'context') {
      const source = contextField(bound.path, at);
      if (source && !fits(typesOf(source, scope.page.contextSchema), typesOf(property, property))) {
        report(
          'plan.binding.type_mismatch',
          at,
          `context field \`${bound.path}\` does not have the type field \`${field}\` needs`,
          'Bind a context field of the field’s type, or a literal.',
        );
      }
      if (
        field === anchorField &&
        access?.anchor.context !== undefined &&
        bound.path !== access.anchor.context
      ) {
        report(
          'plan.anchor.not_on_surface',
          at,
          `the anchor \`${anchorField}\` must come from route context field \`${access.anchor.context}\`, which names the ${access.anchor.entity}`,
          `Bind it to { "context": "${access.anchor.context}" }.`,
        );
      }
    } else {
      report(
        'plan.binding.direction',
        at,
        'a query value cannot be bound to a record or resource output',
        'Bind it to a literal ({ "const": … }) or a route context field ({ "context": … }).',
      );
    }
  }
}

/** A create's anchor: from the route context field naming the class's anchor entity. */
function checkCreateAnchor(scope: CollectionViewScope, access: AccessClass | undefined): void {
  const { ctx, view, vat, page, collection, contextField } = scope;
  const anchorContext = access?.anchor.context;
  const alternative =
    anchorContext === undefined
      ? `Page surface \`${page.surface}\` names no ${collection.anchor.entity} in its route context; create records on a surface whose access class names its anchor.`
      : `Bind anchor to { "context": "${anchorContext}" }.`;
  if (view.anchor === undefined) {
    ctx.report(
      'plan.anchor.not_on_surface',
      vat,
      `a create view needs \`anchor\`: the route context field naming the record's ${collection.anchor.entity}`,
      alternative,
    );
    return;
  }
  const bound = bindingKind(view.anchor);
  if (bound.kind !== 'context' || (access !== undefined && bound.path !== anchorContext)) {
    ctx.report(
      'plan.anchor.not_on_surface',
      `${vat}/anchor`,
      `the anchor must come from the route context field that names the ${collection.anchor.entity}${anchorContext === undefined ? '' : ` (\`${anchorContext}\`)`}, never from a literal or form value`,
      alternative,
    );
  } else {
    contextField(bound.path, `${vat}/anchor`);
  }
}
