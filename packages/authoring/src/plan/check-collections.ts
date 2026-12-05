/**
 * The plan checker's collection declarations (ADR-0016): each of the plan's own collections is a
 * valid `feature-storage` collection, anchored on a required string field to an entity the
 * catalog names, under an access class a page surface offers for that entity. Views over them
 * are `check-collection-views.ts`; collections no view uses are reported after the pages.
 */

import { ProtocolError, validateValue } from '@eachform/protocol';
import type { AccessClass, CapabilityCatalog, PlanCollection } from '@eachform/protocol';

import { checkCollectionKinds } from './check-kinds.ts';
import type { CheckContext } from './check-support.ts';
import { list, pointerSegment } from './check-support.ts';
import { lowerCollection } from './lower.ts';

/** Every collection the plan declares, in name order (before the pages that use them). */
export function checkCollections(ctx: CheckContext): void {
  const { catalog, storage, collections, collectionNames, report } = ctx;
  const entities = catalogEntities(catalog);
  const classesNamed = (name: string): { surface: string; access: AccessClass }[] =>
    Object.entries(storage?.surfaces ?? {}).flatMap(([surface, support]) => {
      const access = support?.accessClasses[name];
      return access ? [{ surface, access }] : [];
    });
  const allClasses = [
    ...new Set(
      Object.values(storage?.surfaces ?? {}).flatMap((support) =>
        Object.keys(support?.accessClasses ?? {}),
      ),
    ),
  ].toSorted();
  for (const name of collectionNames) {
    const collection = collections[name];
    if (collection === undefined) continue;
    const at = `/collections/${pointerSegment(name)}`;
    const problem = storageProblem(name, collection);
    if (problem !== undefined) {
      report(
        'plan.collection.schema',
        at,
        `collection \`${name}\` is not a valid feature-storage collection: ${problem}`,
        'Use the record schema subset of protocol/schemas/feature-storage.schema.json: a closed object of string, number, integer, boolean, array and object fields (no pattern or format), indexes on top-level string, integer or boolean fields, and every required name declared.',
      );
    }
    checkCollectionKinds(ctx, collection, at);
    const anchor = collection.record.properties[collection.anchor.field];
    const required = collection.record.required ?? [];
    if (anchor?.type !== 'string' || !required.includes(collection.anchor.field)) {
      const candidates = Object.entries(collection.record.properties)
        .filter(([field, schema]) => schema?.type === 'string' && required.includes(field))
        .map(([field]) => field);
      report(
        'plan.anchor.field',
        `${at}/anchor/field`,
        `anchor field \`${collection.anchor.field}\` is not a required top-level string field of the record`,
        `Anchor on a required string field (${list(candidates)}), or add one that holds the ${collection.anchor.entity} id.`,
      );
    }
    if (!entities.has(collection.anchor.entity)) {
      report(
        'plan.anchor.unknown_entity',
        `${at}/anchor/entity`,
        `no capability in the catalog names a \`${collection.anchor.entity}\` entity`,
        `Anchor records to an entity the catalog names: ${list([...entities].toSorted())}.`,
      );
    }
    if (storage === undefined) {
      report(
        'plan.access.unavailable',
        `${at}/access`,
        `access class \`${collection.access}\` cannot be checked: the catalog (version ${catalog.catalogVersion}) describes no storage`,
        'Export a version 2 catalog (with `storage`) from a host that registers access classes on a page surface, then check again.',
      );
      continue;
    }
    const offered = classesNamed(collection.access);
    if (offered.length === 0) {
      report(
        'plan.access.unavailable',
        `${at}/access`,
        `no page surface offers access class \`${collection.access}\``,
        `Use an access class the host offers: ${list(allClasses)}.`,
      );
    } else if (entities.has(collection.anchor.entity)) {
      const other = offered.find(({ access }) => access.anchor.entity !== collection.anchor.entity);
      if (other) {
        report(
          'plan.anchor.mismatch',
          `${at}/anchor/entity`,
          `access class \`${collection.access}\` anchors records to \`${other.access.anchor.entity}\`, not \`${collection.anchor.entity}\``,
          `Anchor the collection to \`${other.access.anchor.entity}\`, or use an access class anchored to \`${collection.anchor.entity}\`.`,
        );
      }
    }
  }
}

/** Collections declared but used by no view (after the pages are checked). */
export function checkUnusedCollections(ctx: CheckContext): void {
  for (const name of ctx.collectionNames) {
    if (!ctx.usedCollections.has(name)) {
      ctx.report(
        'plan.collection.unused',
        `/collections/${pointerSegment(name)}`,
        `collection \`${name}\` is declared but no view uses it`,
        'Remove it, or add a view over it (its records persist across feature versions).',
        'warning',
      );
    }
  }
}

/** Every entity the catalog names: `names` relationships and access class anchors. */
function catalogEntities(catalog: CapabilityCatalog): Set<string> {
  const entities = new Set<string>();
  for (const capability of Object.values(catalog.capabilities)) {
    for (const relationship of capability?.relationships ?? []) {
      if (relationship.type === 'names' && relationship.entity !== undefined) {
        entities.add(relationship.entity);
      }
    }
  }
  if (catalog.catalogVersion === 2) {
    for (const support of Object.values(catalog.storage?.surfaces ?? {})) {
      for (const access of Object.values(support?.accessClasses ?? {})) {
        if (access) entities.add(access.anchor.entity);
      }
    }
  }
  return entities;
}

/** Why the lowered collection is not a valid `feature-storage` collection, if it is not. */
function storageProblem(name: string, collection: PlanCollection): string | undefined {
  try {
    validateValue('feature-storage', {
      protocol: 1,
      collections: { [name]: lowerCollection(collection) },
    });
    return undefined;
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error;
    return `${error.message} (${error.stage})`;
  }
}
