/**
 * The plan checker's field kinds (ADR-0035):
 *
 * - `plan.field.kind_unsupported`: a record field's `kind` is not among the catalog's
 *   `storage.fieldTypes` (a host SDK that cannot render or validate it; fail closed).
 * - `plan.reference.unresolvable`: no authorable resource of the catalog lists the entity a
 *   reference field names by id and name (`names` with `label`, no required input).
 * - `plan.reference.not_on_surface`: a view shows or edits a reference, but the page's surface
 *   reads no such resource.
 * - `plan.sort.field`: a list's `sort` names no top-level string, number, integer or boolean
 *   field of the collection.
 */

import type { PlanCollection } from '@eachform/protocol';

import type { CollectionViewScope } from './check-collection-fields.ts';
import type { CheckContext } from './check-support.ts';
import { list, pointerSegment } from './check-support.ts';
import { fieldKind } from './controls.ts';
import { referenceSource, referenceSources } from './references.ts';

/** Entities some authorable resource lists by name. */
function referable(ctx: CheckContext): string[] {
  const entities = new Set<string>();
  for (const capability of Object.values(ctx.catalog.capabilities)) {
    for (const relationship of capability?.relationships ?? []) {
      if (relationship.type === 'names' && relationship.entity !== undefined) {
        entities.add(relationship.entity);
      }
    }
  }
  return [...entities].filter((entity) => referenceSources(ctx.catalog, entity).length > 0);
}

/** The kinds of every field of `collection` (at every level), against the catalog. */
export function checkCollectionKinds(
  ctx: CheckContext,
  collection: PlanCollection,
  at: string,
): void {
  const supported = ctx.storage?.fieldTypes;
  const walk = (schema: unknown, path: string, depth: number): void => {
    if (depth > 16 || typeof schema !== 'object' || schema === null) return;
    const kind = fieldKind(schema);
    if (kind !== undefined && supported !== undefined && !supported.includes(kind)) {
      ctx.report(
        'plan.field.kind_unsupported',
        `${path}/kind`,
        `this host does not support \`${kind}\` fields (it supports ${list([...supported])})`,
        'Use a supported field type, or update the host SDK and export its catalog again.',
      );
    }
    const entity: unknown = Reflect.get(schema, 'entity');
    if (kind === 'reference' && typeof entity === 'string') {
      if (referenceSources(ctx.catalog, entity).length === 0) {
        ctx.report(
          'plan.reference.unresolvable',
          `${path}/entity`,
          `no resource of the host lists \`${entity}\` entities by name, so the field could not offer or show them`,
          `Refer to an entity the host lists: ${list(referable(ctx).toSorted())}.`,
        );
      }
    }
    const properties: unknown = Reflect.get(schema, 'properties');
    if (typeof properties === 'object' && properties !== null) {
      for (const [field, child] of Object.entries(properties)) {
        walk(child, `${path}/properties/${pointerSegment(field)}`, depth + 1);
      }
    }
    const items: unknown = Reflect.get(schema, 'items');
    if (items !== undefined) walk(items, `${path}/items`, depth + 1);
  };
  walk(collection.record, `${at}/record`, 0);
}

/**
 * A reference field a view shows or edits (`field` of the collection, at `at`): its page reads
 * the resource listing the entity, which needs that resource's permissions.
 */
export function checkReferenceField(scope: CollectionViewScope, field: string, at: string): void {
  const { ctx, page, collection } = scope;
  const property = Object.hasOwn(collection.record.properties, field)
    ? collection.record.properties[field]
    : undefined;
  if (property?.type !== 'string' || property.kind !== 'reference') return;
  const entity = property.entity ?? '';
  if (referenceSources(ctx.catalog, entity).length === 0) return; // reported on the collection
  const source = referenceSource(ctx.catalog, entity, page.surface);
  if (source === undefined) {
    ctx.report(
      'plan.reference.not_on_surface',
      at,
      `page surface \`${page.surface}\` reads no resource that lists \`${entity}\` entities`,
      `Place the page on a surface that reads one of: ${list(
        referenceSources(ctx.catalog, entity).map((candidate) => candidate.resource),
      )}.`,
    );
    return;
  }
  for (const permission of source.permissions) ctx.need(permission, at);
}

const SORTABLE: ReadonlySet<string> = new Set(['string', 'number', 'integer', 'boolean']);

/** A list's `sort`: a top-level scalar field of its collection. */
export function checkSort(scope: CollectionViewScope): void {
  const { ctx, view, vat, collection } = scope;
  if (view.kind !== 'list' || view.sort === undefined) return;
  const { field } = view.sort;
  const properties = collection.record.properties;
  const property = Object.hasOwn(properties, field) ? properties[field] : undefined;
  if (property === undefined || !SORTABLE.has(property.type)) {
    const sortable = Object.entries(properties)
      .filter(([, schema]) => schema !== undefined && SORTABLE.has(schema.type))
      .map(([name]) => name)
      .toSorted();
    ctx.report(
      'plan.sort.field',
      `${vat}/sort/field`,
      property === undefined
        ? `collection \`${view.collection}\` has no field \`${field}\``
        : `a list cannot be sorted by \`${field}\`, a ${property.type} field`,
      `Sort by one of: ${list(sortable)}.`,
    );
  }
}
