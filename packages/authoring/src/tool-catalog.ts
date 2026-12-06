/**
 * `catalog_search` and `catalog_describe` (experience plan §8.3): the scoped catalog as tool
 * results. Only what a plan may use is searchable: authorable capabilities (with relationships to
 * authorable targets only), record storage and the declared roles. Never credentials, endpoints,
 * records or catalog diagnostics. Pure.
 */

import type { CapabilityCatalog } from '@eachform/protocol';

import { HOST_DECIDES_NOTE } from './brief.ts';
import type { Capability } from './brief.ts';
import { expressionDocs, expressionSearchWords } from './expression-docs.ts';
import { fieldKindDocs, referableEntities } from './field-kind-docs.ts';

/** Most results a search returns. */
const MAX_RESULTS = 10;
/** Longest tool result (characters). */
export const MAX_TOOL_RESULT: number = 24 * 1024;

interface Entry {
  readonly id: string;
  readonly line: string;
  readonly text: string;
  readonly detail: () => unknown;
}

const oneLine = (text: string): string => {
  const flat = text.replaceAll(/\s+/g, ' ').trim();
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
};

/** Bounds a tool result's text. */
export function bounded(text: string, max: number = MAX_TOOL_RESULT): string {
  return text.length > max ? `${text.slice(0, max)}\n… (cut at ${max} characters)` : text;
}

function capabilityDetail(catalog: CapabilityCatalog, id: string, capability: Capability) {
  const schemas = Object.fromEntries(
    Object.entries(capability.schemas).flatMap(([role, key]) =>
      key === undefined ? [] : [[role, { key, schema: catalog.schemas[key] ?? null }]],
    ),
  );
  return {
    id,
    kind: capability.kind,
    name: capability.name,
    version: capability.version,
    description: capability.description,
    ...(capability.meaning === undefined ? {} : { meaning: capability.meaning }),
    permissions: capability.permissions,
    ...(capability.roles === undefined
      ? {}
      : { declaredRoles: capability.roles, rolesNote: HOST_DECIDES_NOTE }),
    ...(capability.effect === undefined ? {} : { effect: capability.effect }),
    ...(capability.label === undefined ? {} : { label: capability.label }),
    ...regionDetail(catalog, capability),
    ...menuDetail(capability),
    relationships: capability.relationships.filter(
      (edge) => edge.target === undefined || catalog.capabilities[edge.target]?.authorable,
    ),
    schemas,
  };
}

/** How to write a region's layout (ADR-0031). */
export const REGION_DOC =
  'A replaceable region of an app screen. Rearrange it with replaceRegion: { "op": "replaceRegion", "region": <name>, "definition": { "layout": [{ "cells": [{ "block": <block> } | { "view": <view id> }] }], "views"?: [<view with id>] } }. Rows go top to bottom; a row of 2-3 cells shows them side by side on a wide screen and stacked on a phone. A block no cell places is hidden (presentation only: the app still decides what each block shows and who sees it). Views add the feature’s own read-only content beside the blocks: a collection list or summary through the region’s access classes (storage surface named like the region), filtered by the region’s context; no forms, links or moves. "definition": null gives the region its usual layout back. One feature per organization may rearrange a region.';

/** How to write a menu's arrangement (ADR-0041). */
export const MENU_DOC =
  'A menu of the app. Arrange it with arrangeMenu: { "op": "arrangeMenu", "menu": <name>, "profile": { "items": [{ "entry": <entry id> } | { "page": <page slug> } (each may add "label": <new name>) | { "group": <group name>, "items": [<links>] }], "hidden"?: [{ "entry": <id> } | { "page": <slug> }] } }. List every link in the order wanted (the current menu is in the draft outline; links left out follow in their usual order). A group shows as one menu entry that opens its links (like "More"). Hidden links leave the menu only: their pages still open for everyone the app allows, and nobody sees a link the app would not show them. Reserved entries keep their place, name and visibility: never name them. Pages are the organization’s feature pages on the menu’s page surface, by slug. "profile": null gives the menu its usual order back. One feature per organization may arrange a menu.';

/** A menu's entries (customizable or reserved, with labels and roles) and how to arrange it. */
function menuDetail(capability: Capability): Record<string, unknown> {
  if (capability.kind !== 'slot' || capability.menu === undefined) return {};
  return {
    menu: {
      usualOrder: capability.menu.entries.map((entry) => ({
        entry: entry.id,
        label: entry.label,
        ...(entry.reserved ? { reserved: true } : {}),
        ...(entry.roles === undefined ? {} : { roles: entry.roles }),
      })),
      ...(capability.menu.pages === undefined ? {} : { pagesOf: capability.menu.pages }),
      howTo: MENU_DOC,
    },
  };
}

/** A region's blocks (by name, label and description) and how to rearrange it. */
function regionDetail(catalog: CapabilityCatalog, capability: Capability): Record<string, unknown> {
  const places = capability.relationships.flatMap((edge) =>
    edge.type === 'places' && edge.target !== undefined ? [edge.target] : [],
  );
  if (capability.kind !== 'slot' || places.length === 0) return {};
  const blocks = places.map((target) => {
    const block = catalog.capabilities[target];
    const entry: Record<string, string> = {
      block: block?.name ?? target.replace(/^component:/, ''),
      description: block?.description ?? '',
    };
    if (block?.label !== undefined) entry['label'] = block.label;
    return entry;
  });
  return { region: { usualOrder: blocks, howTo: REGION_DOC } };
}

/** Everything searchable in `catalog`, by id. */
function entries(catalog: CapabilityCatalog): Map<string, Entry> {
  const found = new Map<string, Entry>();
  for (const [id, capability] of Object.entries(catalog.capabilities).toSorted(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    if (!capability?.authorable) continue;
    found.set(id, {
      id,
      line: `${id} (${capability.kind}): ${oneLine(capability.description)}`,
      text: [
        id,
        capability.name,
        capability.description,
        capability.meaning ?? '',
        capability.label ?? '',
        // A region is found by what people call rearranging a screen (ADR-0031).
        capability.relationships.some((edge) => edge.type === 'places')
          ? 'region layout rearrange reorder move hide show beside side by side columns screen page card'
          : '',
        // A menu is found by what people call arranging navigation (ADR-0041).
        capability.menu === undefined
          ? ''
          : `menu navigation nav sidebar order reorder rename group hide show tabs links more ${capability.menu.entries.map((entry) => entry.label).join(' ')}`,
      ]
        .join(' ')
        .toLowerCase(),
      detail: () => capabilityDetail(catalog, id, capability),
    });
  }
  const storage = catalog.storage;
  if (storage) {
    const expressions = storage.expressions ?? [];
    found.set('storage', {
      id: 'storage',
      line: `storage (record storage): field types ${storage.fieldTypes.join(', ')}, view kinds ${storage.viewKinds.join(', ')}, limits`,
      text: `storage records collection field types view kinds limits ${storage.fieldTypes.join(' ')} ${storage.viewKinds.join(' ')}${storage.viewKinds.includes('summary') ? ' summary at a glance count total sum breakdown tiles dashboard' : ''}${storage.viewKinds.includes('board') ? ' board kanban columns cards drag move status pipeline lanes' : ''}${expressionSearchWords(expressions)}`,
      detail: () => ({
        id: 'storage',
        fieldTypes: storage.fieldTypes,
        // How to write each field kind, and what a reference may name (ADR-0035).
        fieldKinds: fieldKindDocs(storage.fieldTypes),
        referenceEntities: referableEntities(catalog),
        listSort:
          'A list view may take "sort": { "field": <top-level field>, "direction": "asc" | "desc" }; without it, records are listed by creation time.',
        // Child pages and return after save (ADR-0039).
        afterSave:
          'A page that is not in the navigation and is opened only from one other page is that page\'s child: its address and breadcrumbs sit under it, and, on a page of nothing but forms, its edit and create forms return there after saving and say what they saved ("Added {name}"); a page that also lists records stays put. Change it with setAfterSave on the form: false stays on the form, { "message": "Checked out {equipment}" } returns to the parent saying something else ({field} is what the form sent for that field), { "page": <page id> } returns to another page on the same surface, null restores the default.',
        ...(storage.viewKinds.includes('board')
          ? {
              board:
                'A board view ({ "kind": "board", "collection", "groupBy": <choice field>, "fields": [title, …up to 4 more], "moves"?: [{ "from": [values], "to": value }], "where"?, "sort"?, "links"?, "options"?, "columnLimit"? }) shows one column per choice of groupBy in its declared order. Moves are transitions: they need the access class\'s transition operation and its roles; leave moves out for a read-only board. Change it with setBoard, its card fields with setViewFields, its filter with setViewFilter.',
            }
          : {}),
        viewKinds: storage.viewKinds,
        // Computed values and conditions the host evaluates (ADR-0037).
        ...(expressions.length === 0 ? {} : { expressions: expressionDocs(expressions) }),
        limits: storage.limits,
        surfaces: Object.keys(storage.surfaces),
      }),
    });
    for (const [surface, support] of Object.entries(storage.surfaces)) {
      for (const [name, accessClass] of Object.entries(support?.accessClasses ?? {})) {
        if (!accessClass) continue;
        const id = `storage:${surface}/${name}`;
        found.set(id, {
          id,
          line: `${id} (record access class): ${oneLine(accessClass.description)}`,
          text: `${id} storage records access class collection ${accessClass.description} ${accessClass.anchor.entity}`.toLowerCase(),
          detail: () => ({
            id,
            surface,
            accessClass: name,
            ...accessClass,
            ...(accessClass.writable === undefined
              ? {}
              : {
                  writableNote: `List links to form pages writing these records are shown only where the anchor's ${accessClass.writable.field} is not ${accessClass.writable.not.join(' or ')}; the host still decides every write.`,
                }),
            recordContext: support?.recordContext ?? null,
            rolesNote: HOST_DECIDES_NOTE,
          }),
        });
      }
    }
  }
  for (const [name, role] of Object.entries(catalog.roles ?? {})) {
    const id = `role:${name}`;
    found.set(id, {
      id,
      line: `${id} (declared role): ${oneLine(role?.description ?? '')}`,
      text: `${id} role people who ${role?.description ?? ''}`.toLowerCase(),
      detail: () => ({
        id,
        role: name,
        description: role?.description ?? '',
        usedBy: Object.entries(catalog.capabilities).flatMap(([capability, value]) =>
          value?.authorable && value.roles?.includes(name) ? [capability] : [],
        ),
        note: HOST_DECIDES_NOTE,
      }),
    });
  }
  return found;
}

export interface CatalogTools {
  readonly search: (query: string) => string;
  /** The detail as text, or `undefined` for an unknown id. */
  readonly describe: (id: string) => string | undefined;
  readonly ids: () => readonly string[];
}

/** The catalog tools over `catalog`. */
export function catalogTools(catalog: CapabilityCatalog): CatalogTools {
  const all = entries(catalog);
  return {
    ids: () => [...all.keys()],
    search(query) {
      const terms = query
        .toLowerCase()
        .split(/[^a-z0-9_.:/-]+/)
        .filter((term) => term.length >= 2);
      const scored = [...all.values()]
        .map((entry) => ({
          entry,
          score: terms.filter((term) => entry.text.includes(term)).length,
        }))
        .filter(({ score }) => score > 0)
        .toSorted((a, b) => b.score - a.score)
        .slice(0, MAX_RESULTS);
      if (scored.length === 0) {
        return `Nothing matches “${query.slice(0, 80)}”. Everything a plan may use:\n${[...all.values()].map((entry) => `- ${entry.line}`).join('\n')}`;
      }
      return scored.map(({ entry }) => `- ${entry.line}`).join('\n');
    },
    describe(id) {
      const entry = all.get(id);
      return entry === undefined ? undefined : bounded(JSON.stringify(entry.detail()));
    },
  };
}
