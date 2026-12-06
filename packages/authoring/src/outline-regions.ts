/**
 * The regions part of a draft's outline (ADR-0031), for Studio's region editor: every region the
 * catalog offers to plans, with its label, its blocks in their usual order (with labels), the
 * draft's layout of it (or `null`: the usual one), and the feature content the editor may place
 * beside a block. That content is a read-only list of one of the draft's collections that the
 * region can show (its access class is offered on the region, anchored by the region's context),
 * built like the draft's own list of it when it has one. Pure.
 */

import type {
  CapabilityCatalog,
  CollectionView,
  DisplayField,
  FeaturePlan,
  PlanRegion,
  PlanView,
} from '@eachform/protocol';

import { isCollectionView, viewsOf } from './ops/access.ts';
import { collectionName } from './ops/describe.ts';

export interface OutlineRegionPanel {
  /** The view id a cell names. */
  readonly id: string;
  readonly title: string;
  readonly view: PlanView;
}

export interface OutlineRegion {
  readonly name: string;
  readonly label: string;
  readonly blocks: readonly { readonly block: string; readonly label: string }[];
  readonly layout: PlanRegion | null;
  readonly panels: readonly OutlineRegionPanel[];
}

type CollectionField = CollectionView['fields'][number];

/** A plain displayed record value (no computed value, no condition). */
const isPlainDisplay = (field: CollectionField): field is DisplayField =>
  'value' in field && !('compute' in field.value) && field.visibleWhen === undefined;

/** The draft's own list of `collection` (its fields and title), if it has one. */
function listOf(plan: FeaturePlan, collection: string) {
  for (const page of Object.values(plan.pages)) {
    for (const view of page ? viewsOf(page) : []) {
      if (isCollectionView(view) && view.kind === 'list' && view.collection === collection) {
        return { title: view.title ?? page?.title, fields: view.fields.filter(isPlainDisplay) };
      }
    }
  }
  return undefined;
}

/** Read-only lists of the draft's collections that `region` may show. */
function panelsFor(
  plan: FeaturePlan,
  catalog: CapabilityCatalog,
  region: string,
  layout: PlanRegion | null,
): OutlineRegionPanel[] {
  const placed = (layout?.views ?? []).flatMap((view) =>
    view.id === undefined ? [] : [{ id: view.id, title: view.title ?? view.id, view }],
  );
  const classes = catalog.storage?.surfaces[region]?.accessClasses ?? {};
  const suggested = Object.entries(plan.collections ?? {}).flatMap(([name, collection]) => {
    const access = collection ? classes[collection.access] : undefined;
    if (!collection || !access?.operations.includes('list') || access.anchor.context === undefined)
      return [];
    if (access.anchor.entity !== collection.anchor.entity) return [];
    if (placed.some((panel) => panel.id === name)) return [];
    if (!collection.indexes.includes(collection.anchor.field)) return [];
    const own = listOf(plan, name);
    const fields =
      own?.fields.slice(0, 4) ??
      Object.entries(collection.record.properties)
        .filter(([field, schema]) => field !== collection.anchor.field && schema?.type === 'string')
        .slice(0, 3)
        .map(([field]): DisplayField => ({ label: field, value: { field } }));
    const [first, ...rest] = fields;
    if (first === undefined) return [];
    const title = own?.title ?? collectionName(plan, name);
    const view: PlanView = {
      id: name,
      title,
      kind: 'list',
      collection: name,
      where: { [collection.anchor.field]: { context: access.anchor.context } },
      fields: [first, ...rest],
    };
    return [{ id: name, title, view }];
  });
  return [...placed, ...suggested];
}

/** Every region the catalog offers to plans, as the editor needs it. */
export function regionsOutline(plan: FeaturePlan, catalog: CapabilityCatalog): OutlineRegion[] {
  return Object.values(catalog.capabilities).flatMap((capability) => {
    if (capability?.kind !== 'slot' || !capability.authorable) return [];
    const blocks = capability.relationships.flatMap((edge) =>
      edge.type === 'places' && edge.target !== undefined ? [edge.target] : [],
    );
    if (blocks.length === 0) return [];
    // The catalog lists a region's blocks in the order the host shows them.
    const usual = blocks.map((target) => target.replace(/^component:/, ''));
    const layout = plan.regions?.[capability.name] ?? null;
    return [
      {
        name: capability.name,
        label: capability.label ?? capability.name,
        blocks: usual.map((block) => ({
          block,
          label: catalog.capabilities[`component:${block}`]?.label ?? block,
        })),
        layout,
        panels: panelsFor(plan, catalog, capability.name, layout),
      },
    ];
  });
}
