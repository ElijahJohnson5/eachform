/**
 * Reference fields (ADR-0035): which host resource lists the entities a `reference` field may
 * name, derived from the catalog alone so the checker and the lowering always agree. A resource
 * resolves `entity` when it is authorable, its `names` relationship marks `/…/<id>` of its
 * output as `entity` with a `label` beside it, it needs no input, and (for a page) its surface
 * reads it. Candidates are taken in capability id order: same catalog, same resource.
 *
 * The lowered page reads it as data key `ref<Entity>` (`refUser`; upper case keeps it apart from
 * view ids) and offers its elements by id and label. The host SDK checks a submitted id against
 * the same resource, resolved for the submitting user on the server.
 */

import type { CapabilityCatalog } from '@eachform/protocol';

/** How a page reads the entities a reference names. */
export interface ReferenceSource {
  readonly entity: string;
  /** The resource's name (`users.list`). */
  readonly resource: string;
  /** Its capability id (`resource:users.list`). */
  readonly capability: string;
  /** The data key the page reads it under (`refUser`). */
  readonly key: string;
  /** Dotted path of the element array in the output (`items`). */
  readonly items: string;
  /** Member of each element holding the id, and the one holding the name. */
  readonly value: string;
  readonly label: string;
  /** The permissions reading it needs. */
  readonly permissions: readonly string[];
}

type Capability = NonNullable<CapabilityCatalog['capabilities'][string]>;

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The data key of a reference source: `ref` and the entity with an upper-case first letter. */
export function referenceKey(entity: string): string {
  return `ref${entity.charAt(0).toUpperCase()}${entity.slice(1)}`;
}

/** `/items/id` → { items: 'items', member: 'id' }; a pointer without an array path: none. */
function split(pointer: string): { items: string; member: string } | undefined {
  const segments = pointer.split('/').slice(1);
  const member = segments.pop();
  if (member === undefined || segments.length === 0) return undefined;
  return { items: segments.join('.'), member };
}

/** Whether `capability`'s input schema needs nothing (no required members). */
function needsNoInput(catalog: CapabilityCatalog, capability: Capability): boolean {
  const key = capability.schemas?.input;
  const schema = key === undefined ? undefined : catalog.schemas[key];
  if (!isObject(schema)) return key === undefined;
  const required = schema['required'];
  return !Array.isArray(required) || required.length === 0;
}

/** Every resource able to list `entity` by name, in capability id order. */
export function referenceSources(catalog: CapabilityCatalog, entity: string): ReferenceSource[] {
  const out: ReferenceSource[] = [];
  for (const [id, capability] of Object.entries(catalog.capabilities).toSorted(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    if (capability?.kind !== 'resource' || !capability.authorable) continue;
    if (!needsNoInput(catalog, capability)) continue;
    for (const relationship of capability.relationships) {
      if (relationship.type !== 'names' || relationship.entity !== entity) continue;
      if (relationship.field === undefined || relationship.label === undefined) continue;
      const value = split(relationship.field);
      const label = split(relationship.label);
      if (value === undefined || label === undefined || value.items !== label.items) continue;
      out.push({
        entity,
        resource: capability.name,
        capability: id,
        key: referenceKey(entity),
        items: value.items,
        value: value.member,
        label: label.member,
        permissions: capability.permissions,
      });
      break;
    }
  }
  return out;
}

/** The resources page surface `surface` reads. */
function surfaceReads(catalog: CapabilityCatalog, surface: string): Set<string> {
  const capability = catalog.capabilities[`pageSurface:${surface}`];
  return new Set(
    (capability?.relationships ?? []).flatMap((relationship) =>
      relationship.type === 'reads' && relationship.target !== undefined
        ? [relationship.target]
        : [],
    ),
  );
}

/** The resource a page on `surface` reads `entity` references through, if one can. */
export function referenceSource(
  catalog: CapabilityCatalog,
  entity: string,
  surface: string,
): ReferenceSource | undefined {
  const reads = surfaceReads(catalog, surface);
  return referenceSources(catalog, entity).find((source) => reads.has(source.capability));
}

/** The `referenceOptions` of a lowered tree for `source`. */
export function referenceOptions(source: ReferenceSource): {
  readonly items: { readonly bind: string };
  readonly value: string;
  readonly label: string;
} {
  return {
    items: { bind: `data.${source.key}.${source.items}` },
    value: source.value,
    label: source.label,
  };
}
