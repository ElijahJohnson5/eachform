/**
 * How to write each field kind (ADR-0035) a host supports, for the model's catalog search
 * (`tool-catalog.ts`): the record schema to use, what the value is, and for references the
 * entities this host lists by name. Generated from the catalog, never maintained per host.
 */

import type { CapabilityCatalog } from '@eachform/protocol';

import { referenceSources } from './plan/references.ts';

const KIND_DOCS: Readonly<Record<string, string>> = {
  date: '{ "type": "string", "kind": "date" }: a calendar date (YYYY-MM-DD), no time zone; e.g. a due date.',
  dateTime:
    '{ "type": "string", "kind": "dateTime" }: an instant in UTC (YYYY-MM-DDTHH:MM:SS.sssZ), entered and shown in the viewer’s time zone; e.g. a visit time.',
  longText:
    '{ "type": "string", "kind": "longText", "maxLength": 4000 }: several lines of text (default at most 2000 characters, up to 10000).',
  money:
    '{ "type": "integer", "kind": "money", "currency": "USD", "minimum": 0 }: an amount in integer minor units (cents) of one ISO 4217 currency; never a float.',
  reference:
    '{ "type": "string", "kind": "reference", "entity": "<entity>" }: the id of a host entity, chosen from and shown by the resource that lists it.',
  enum: '{ "type": "string", "enum": ["low", "normal", "high"] }: one of fixed choices; lists sort in this order. Choices may be added after publishing; never removed or renamed.',
};

/** The entities reference fields may name in `catalog`, with the resource listing each. */
export function referableEntities(catalog: CapabilityCatalog): Record<string, string> {
  const entities = new Set<string>();
  for (const capability of Object.values(catalog.capabilities)) {
    for (const relationship of capability?.relationships ?? []) {
      if (relationship.type === 'names' && relationship.entity !== undefined) {
        entities.add(relationship.entity);
      }
    }
  }
  const out: Record<string, string> = {};
  for (const entity of [...entities].toSorted()) {
    const [source] = referenceSources(catalog, entity);
    if (source !== undefined) out[entity] = source.resource;
  }
  return out;
}

/** How to write each kind among `fieldTypes`, by kind. */
export function fieldKindDocs(fieldTypes: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    fieldTypes.flatMap((type) => {
      const doc = KIND_DOCS[type];
      return doc === undefined ? [] : [[type, doc]];
    }),
  );
}
