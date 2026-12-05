/**
 * Deterministic lowering of a checked FeaturePlanV1 into an ordinary feature bundle (ADR-0015,
 * ADR-0016): a `feature-manifest` with `pages`, one `ui-tree` per page and, when the plan declares
 * collections, a `feature-storage` document. Nothing here is a new trust path: the bundle installs
 * through the local config, `eachform dev pin` and the runtime's bundle verification exactly like
 * a hand-written one.
 *
 * Mapping (generic, never per feature):
 *
 * - A page's single `view` is data key `view`; each of `views` uses its `id` as data key and, for
 *   edit and create views, as form id. Several views are a `stack` (gap `lg`) in order; a view
 *   `title` is a strong `text` before it.
 * - Resource views: the source is the data source `{ resource, input }`, with literal inputs as
 *   literals and route context inputs as `slot.<path>` bindings. `list`: a `list` node over
 *   `data.<key>.<items>`; each element renders its fields. `detail`: the fields of `data.<key>`.
 * - Collection views: `list` reads `{ query: { collection, where, limit } }` (limit 50 unless
 *   given) and lists `data.<key>.items`; `detail` and `edit` read `{ record: { collection, id } }`.
 *   Record body fields bind as `item.body.<path>` / `data.<key>.body.<path>`, system fields as
 *   `item.<name>` / `data.<key>.<name>`. `edit` is a form with `saveRecord` on the same record,
 *   its controls starting at the stored values; `create` a form with `createRecord` whose `set`
 *   holds the view's fixed values (`set`, literals) and the anchor from the route context. Controls come from the field's schema
 *   (`controls.ts`): select for an enum, text input, number input with the schema's bounds,
 *   checkbox, and for field kinds (ADR-0035) date, date-time, amount, text area and reference
 *   controls. `action` views (ADR-0018): `action-lower.ts`. `summary` views (ADR-0036): one
 *   aggregate query and a `summary` node (`lower-summary.ts`).
 * - Field kinds (ADR-0035): a displayed record field with a `kind` gets a `format` (only those,
 *   and shown choices with `options`, so plans without either lower to the same bytes as
 *   before); a reference field, edited or shown, makes the page read the resource that lists
 *   its entity (`references.ts`) under data key `ref<Entity>`. A list's `sort` becomes its
 *   query's `orderBy`.
 * - Fields: `text` fields form one `keyValue`; each `badge` field is a muted label and a badge.
 *   Context fields bind to `slot.<path>`, literals stay literals.
 * - Links become `link` nodes to the target page's slug, after the fields (per row in lists).
 * - Collections become `storage.json`: each collection with `access: { class, anchor }` and
 *   version 1 unless given, in name order. The collection name and record field names are the
 *   stable identifiers: labels never change storage, data keys or form ids.
 * - Ranges are `^<catalog version>` of each capability used; permissions are the plan's.
 *
 * Same plan and catalog, same bytes: JSON is written in RFC 8785 member order, pretty-printed,
 * and every digest is over the canonical form.
 */

import { canonicalize, digestJson, validateValue } from '@eachform/protocol';
import type {
  CapabilityCatalog,
  CollectionDefinition,
  CollectionView,
  DisplayField,
  EditField,
  FeatureManifest,
  FeaturePlan,
  FeatureStorage,
  PlanBinding,
  PlanCollection,
  PlanLink,
  ResourceView,
  UiTree,
} from '@eachform/protocol';

import { actionForm, stepActions } from './action-lower.ts';
import {
  bindingKind,
  isComputedValue,
  isResourceView,
  isSummaryView,
  pageViews,
} from './binding.ts';
import { controlFor } from './controls.ts';
import {
  binderAt,
  computedFormat,
  formBinder,
  formChildren,
  formUsesExpressions,
  lowerComputation,
  lowerCondition,
} from './expression-lower.ts';
import { choiceFormat, displayFormat, kindControlNode } from './kind-lower.ts';
import { summaryView } from './lower-summary.ts';
import { referenceSource } from './references.ts';
import type { ReferenceSource } from './references.ts';

/** One file of a lowered bundle: a path inside the bundle and its exact text. */
export interface LoweredFile {
  readonly path: string;
  readonly text: string;
}

/** Result of {@link lowerPlan}. */
export interface LoweredBundle {
  readonly manifest: FeatureManifest;
  /** `manifest.json` first, then `pages/<id>.json` in page-id order, then `storage.json`. */
  readonly files: readonly LoweredFile[];
  /** Canonical digest of the manifest (what `eachform dev pin` records). */
  readonly manifestDigest: string;
}

/** Path of the lowered `feature-storage` document inside the bundle. */
export const STORAGE_PATH = 'storage.json';

/** Records a collection list view shows when the plan sets no `limit`. */
export const DEFAULT_LIST_LIMIT = 50;

type PlanPage = NonNullable<FeaturePlan['pages'][string]>;

/** Pretty JSON in canonical member order, with a final newline. */
export function stableJson(value: unknown): string {
  return `${JSON.stringify(JSON.parse(canonicalize(value)), null, 2)}\n`;
}

/** The `feature-storage` collection a plan collection lowers to. */
export function lowerCollection(collection: PlanCollection): CollectionDefinition {
  return {
    version: collection.version ?? 1,
    ...(collection.description === undefined ? {} : { description: collection.description }),
    record: collection.record,
    indexes: collection.indexes,
    maxRecordBytes: collection.maxRecordBytes,
    maxRecordsPerTenant: collection.maxRecordsPerTenant,
    access: { class: collection.access, anchor: collection.anchor.field },
  };
}

/** The plan's `feature-storage` document, or `undefined` when it declares no collections. */
export function lowerStorage(plan: FeaturePlan): FeatureStorage | undefined {
  const entries = Object.entries(plan.collections ?? {}).toSorted(([a], [b]) => (a < b ? -1 : 1));
  if (entries.length === 0) return undefined;
  const collections: FeatureStorage['collections'] = {};
  for (const [name, collection] of entries) {
    if (collection) collections[name] = lowerCollection(collection);
  }
  return { protocol: 1, collections };
}

/**
 * How bindings of one view lower: output or record fields under `prefix` (`item`, or
 * `data.<key>`), and whether they are record bodies (`<prefix>.body.<path>`).
 */
interface Scope {
  readonly prefix: string;
  readonly record: boolean;
  /** The record schema's properties, for the `format` of kinded fields (record scopes). */
  readonly properties?: PlanCollection['record']['properties'];
  /** The source the page reads `entity` references through (registers it on the page). */
  readonly reference?: (entity: string) => ReferenceSource;
}

function expression(binding: PlanBinding, scope: Scope): unknown {
  const bound = bindingKind(binding);
  if (bound.kind === 'const') return bound.value;
  if (bound.kind === 'context') return { bind: `slot.${bound.path}` };
  if (bound.kind === 'record') return { bind: `${scope.prefix}.${bound.name}` };
  return { bind: `${scope.prefix}${scope.record ? '.body' : ''}.${bound.path}` };
}

/** An input value (resource input, query value, record id, anchor): literal or `slot.*`. */
function inputExpression(binding: PlanBinding): unknown {
  return expression(binding, { prefix: 'data', record: false });
}

/** The node showing `fields` with bindings in `scope`. */
function fieldsNode(fields: readonly DisplayField[], scope: Scope): unknown {
  const children: unknown[] = [];
  let rows: unknown[] = [];
  const flush = (): void => {
    if (rows.length > 0) children.push({ type: 'keyValue', items: rows });
    rows = [];
  };
  const bind = binderAt(scope.prefix, scope.record);
  for (const field of fields) {
    // Computed values and conditions (ADR-0037): `expression-lower.ts`.
    const shown = field.value;
    const computed = isComputedValue(shown)
      ? lowerComputation(shown.compute, bind, scope.properties ?? {})
      : undefined;
    const binding = isComputedValue(shown) ? undefined : shown;
    const value = binding === undefined ? computed?.expression : expression(binding, scope);
    const when =
      field.visibleWhen === undefined ? undefined : lowerCondition(field.visibleWhen, bind.field);
    if (field.display === 'badge') {
      flush();
      const node = {
        type: 'stack',
        gap: 'sm',
        children: [
          { type: 'text', value: field.label, tone: 'muted' },
          { type: 'badge', value },
        ],
      };
      // oxlint-disable-next-line unicorn/no-thenable -- a UI tree `when` node
      children.push(when === undefined ? node : { type: 'when', test: when, then: node });
    } else {
      const format =
        binding === undefined
          ? computed && computedFormat(computed.type)
          : ((scope.record && scope.properties !== undefined
              ? displayFormat(binding, scope.properties, scope.reference)
              : undefined) ?? choiceFormat(field.options));
      rows.push({
        label: field.label,
        value,
        ...(format === undefined ? {} : { format }),
        ...(when === undefined ? {} : { when }),
      });
    }
  }
  flush();
  return children.length === 1 ? children[0] : { type: 'stack', gap: 'sm', children };
}

/** `node` followed by its links (bindings in `scope`), or `node` alone without links. */
function withLinks(
  node: unknown,
  links: readonly PlanLink[] | undefined,
  scope: Scope,
  plan: FeaturePlan | undefined,
): unknown {
  if (links === undefined || links.length === 0) return node;
  const linkNodes = links.map((link) => {
    const target = plan?.pages[link.page];
    if (!target) throw new Error(`link to unknown page ${link.page} (check the plan first)`);
    const context = Object.fromEntries(
      Object.entries(link.context ?? {}).flatMap(([name, binding]) =>
        binding === undefined ? [] : [[name, expression(binding, scope)]],
      ),
    );
    return {
      type: 'link',
      label: link.label,
      page: target.slug,
      ...(Object.keys(context).length > 0 ? { context } : {}),
    };
  });
  return { type: 'stack', gap: 'sm', children: [node, ...linkNodes] };
}

/** The form control nodes for `fields` of `collection` (initial values from `valuePrefix`). */
function controls(
  fields: readonly EditField[],
  collection: PlanCollection,
  valuePrefix: string | undefined,
  reference: ((entity: string) => ReferenceSource) | undefined,
): unknown[] {
  return fields.map((field) => {
    const control = controlFor(collection.record.properties[field.field]);
    if ('problem' in control) {
      throw new Error(`field ${field.field} cannot be edited (check the plan first)`);
    }
    const value =
      valuePrefix === undefined ? {} : { value: { bind: `${valuePrefix}.${field.field}` } };
    const base = { name: field.field, label: field.label };
    switch (control.kind) {
      case 'select':
        return {
          type: 'select',
          ...base,
          options: control.values.map((option) => ({
            value: option,
            label: field.options?.[option] ?? option,
          })),
          ...value,
        };
      case 'text':
        return {
          type: 'input',
          inputType: 'text',
          ...base,
          maxLength: control.maxLength,
          ...value,
        };
      case 'number':
        return {
          type: 'input',
          inputType: 'number',
          ...base,
          ...(control.min === undefined ? {} : { min: control.min }),
          ...(control.max === undefined ? {} : { max: control.max }),
          ...value,
        };
      case 'date':
      case 'dateTime':
      case 'textArea':
      case 'money':
      case 'reference':
        return kindControlNode(control, base, value, reference);
      default:
        return { type: 'checkbox', ...base, ...value };
    }
  });
}

/** A form's children: its controls, or with conditions and computed values `formChildren`. */
function formNodes(
  view: CollectionView,
  collection: PlanCollection,
  valuePrefix: string | undefined,
  reference: ((entity: string) => ReferenceSource) | undefined,
  key: string,
): unknown[] {
  if (!formUsesExpressions(view.fields)) {
    return controls(view.fields.filter(isEdit), collection, valuePrefix, reference);
  }
  return formChildren(
    view.fields,
    (field) => controls([field], collection, valuePrefix, reference)[0],
    formBinder(key),
    collection.record.properties,
  );
}

/** One resource view: its data source and node. */
function resourceView(
  view: ResourceView,
  key: string,
  plan: FeaturePlan | undefined,
): { source: unknown; node: unknown } {
  const input = Object.fromEntries(
    Object.entries(view.source.input).flatMap(([field, binding]) =>
      binding === undefined ? [] : [[field, inputExpression(binding)]],
    ),
  );
  const source = { resource: view.source.resource, input };
  if (view.kind === 'list') {
    const item: Scope = { prefix: 'item', record: false };
    return {
      source,
      node: {
        type: 'list',
        items: { bind: `data.${key}.${view.items ?? ''}` },
        item: withLinks(fieldsNode(view.fields, item), view.links, item, plan),
      },
    };
  }
  const scope: Scope = { prefix: `data.${key}`, record: false };
  return { source, node: withLinks(fieldsNode(view.fields, scope), view.links, scope, plan) };
}

type ViewField = CollectionView['fields'][number];
const isDisplay = (field: ViewField): field is DisplayField => Object.hasOwn(field, 'value');
const isEdit = (field: ViewField): field is EditField => Object.hasOwn(field, 'field');

/** One collection view: its data source (none for create) and node. */
function collectionView(
  view: CollectionView,
  key: string,
  plan: FeaturePlan | undefined,
  catalog: CapabilityCatalog | undefined,
  reference: ((entity: string) => ReferenceSource) | undefined,
): { source: unknown; node: unknown } {
  const collection = plan?.collections?.[view.collection];
  if (!collection) throw new Error(`unknown collection ${view.collection} (check the plan first)`);
  const name = view.collection;
  const recordSource = (): unknown => ({
    record: { collection: name, id: view.record ? inputExpression(view.record) : null },
  });
  const kinds = {
    properties: collection.record.properties,
    ...(reference === undefined ? {} : { reference }),
  };
  const here: Scope = { prefix: `data.${key}`, record: true, ...kinds };
  switch (view.kind) {
    case 'list': {
      const where = Object.fromEntries(
        Object.entries(view.where ?? {}).flatMap(([field, binding]) =>
          binding === undefined ? [] : [[field, inputExpression(binding)]],
        ),
      );
      const item: Scope = { prefix: 'item', record: true, ...kinds };
      return {
        source: {
          query: {
            collection: name,
            ...(Object.keys(where).length > 0 ? { where } : {}),
            limit: view.limit ?? DEFAULT_LIST_LIMIT,
            ...(view.sort === undefined
              ? {}
              : {
                  orderBy: {
                    field: view.sort.field,
                    ...(view.sort.direction === undefined
                      ? {}
                      : { direction: view.sort.direction }),
                  },
                }),
          },
        },
        node: {
          type: 'list',
          items: { bind: `data.${key}.items` },
          item: withLinks(fieldsNode(view.fields.filter(isDisplay), item), view.links, item, plan),
        },
      };
    }
    case 'action': {
      if (!catalog) throw new Error('an action view needs the catalog (its action input types)');
      return { source: recordSource(), node: actionForm(view, key, catalog) };
    }
    case 'detail':
      return {
        source: recordSource(),
        node: withLinks(fieldsNode(view.fields.filter(isDisplay), here), view.links, here, plan),
      };
    case 'edit': {
      const id = view.record ? inputExpression(view.record) : null;
      const form = {
        type: 'form',
        id: key,
        submit: { saveRecord: { collection: name, id } },
        children: formNodes(view, collection, `data.${key}.body`, reference, key),
        ...(view.submitLabel === undefined ? {} : { submitLabel: view.submitLabel }),
      };
      return { source: recordSource(), node: withLinks(form, view.links, here, plan) };
    }
    default: {
      // The view's fixed values in field order, then the anchor from the route context.
      const fixed = Object.entries(view.set ?? {})
        .toSorted(([a], [b]) => (a < b ? -1 : 1))
        .flatMap(([field, constant]) => (constant === undefined ? [] : [[field, constant.const]]));
      const set = {
        ...Object.fromEntries(fixed),
        ...(view.anchor ? { [collection.anchor.field]: inputExpression(view.anchor) } : {}),
      };
      const form = {
        type: 'form',
        id: key,
        submit: { createRecord: { collection: name, set } },
        children: formNodes(view, collection, undefined, reference, key),
        ...(view.submitLabel === undefined ? {} : { submitLabel: view.submitLabel }),
      };
      const contextOnly: Scope = { prefix: `data.${key}`, record: true };
      return { source: undefined, node: withLinks(form, view.links, contextOnly, plan) };
    }
  }
}

/**
 * The UI tree of one planned page. `plan` is needed for collection views and links, `catalog`
 * for action views.
 */
export function pageTree(page: PlanPage, plan?: FeaturePlan, catalog?: CapabilityCatalog): UiTree {
  const data: Record<string, unknown> = {};
  const nodes: unknown[] = [];
  // The resources reference fields read their entities through, by data key (ADR-0035).
  const references = new Map<string, ReferenceSource>();
  const reference =
    catalog === undefined
      ? undefined
      : (entity: string): ReferenceSource => {
          const source = referenceSource(catalog, entity, page.surface);
          if (!source) throw new Error(`no resource lists ${entity} (check the plan first)`);
          references.set(source.key, source);
          return source;
        };
  for (const { view, key } of pageViews(page, '')) {
    const lowered = isResourceView(view)
      ? resourceView(view, key, plan)
      : isSummaryView(view)
        ? summaryView(view, key, plan)
        : collectionView(view, key, plan, catalog, reference);
    if (lowered.source !== undefined) data[key] = lowered.source;
    nodes.push(
      view.title === undefined
        ? lowered.node
        : {
            type: 'stack',
            gap: 'md',
            children: [{ type: 'text', value: view.title, tone: 'strong' }, lowered.node],
          },
    );
  }
  for (const [key, source] of references) data[key] = { resource: source.resource, input: {} };
  const root = nodes.length === 1 ? nodes[0] : { type: 'stack', gap: 'lg', children: nodes };
  const tree = { protocol: 1, data, root };
  validateValue('ui-tree', tree);
  return tree;
}

/**
 * Lowers a plan that {@link checkPlan} accepted into bundle files. Validates every file it
 * produces as its protocol document.
 *
 * @throws {ProtocolError} if a produced document is invalid (a plan the checker did not accept)
 */
export function lowerPlan(plan: FeaturePlan, catalog: CapabilityCatalog): LoweredBundle {
  const range = (id: string): string => {
    const capability = catalog.capabilities[id];
    if (!capability) throw new Error(`${id} is not in the catalog (check the plan first)`);
    return `^${capability.version}`;
  };
  const resources: Record<string, string> = {};
  const actions: Record<string, string> = {};
  const pageSurfaces: Record<string, string> = {};
  const pages: NonNullable<FeatureManifest['pages']> = {};
  const files: LoweredFile[] = [];
  for (const [id, page] of Object.entries(plan.pages).toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    if (page === undefined) continue;
    for (const { view } of pageViews(page, '')) {
      if (isResourceView(view)) {
        resources[view.source.resource] = range(`resource:${view.source.resource}`);
      } else if (!isSummaryView(view)) {
        for (const name of stepActions(view)) actions[name] = range(`action:${name}`);
      }
    }
    pageSurfaces[page.surface] = range(`pageSurface:${page.surface}`);
    const tree = pageTree(page, plan, catalog);
    // The resources reference fields read (ADR-0035).
    for (const source of Object.values(tree.data)) {
      if (source !== undefined && 'resource' in source) {
        resources[source.resource] = range(`resource:${source.resource}`);
      }
    }
    const path = `pages/${id}.json`;
    files.push({ path, text: stableJson(tree) });
    pages[id] = {
      surface: page.surface,
      slug: page.slug,
      title: page.title,
      ...(page.navigation ? { navigation: page.navigation } : {}),
      ...(page.audience ? { audience: page.audience } : {}),
      ui: { path, digest: digestJson(tree) },
    };
  }
  const storage = lowerStorage(plan);
  if (storage) {
    validateValue('feature-storage', storage);
    files.push({ path: STORAGE_PATH, text: stableJson(storage) });
  }
  const titles = Object.values(plan.pages).flatMap((page) => (page ? [page.title] : []));
  const manifest: FeatureManifest = {
    protocol: 1,
    id: plan.feature.id,
    version: plan.feature.version,
    description: plan.feature.description ?? `Pages: ${titles.join(', ')}.`,
    requires: { slots: {}, resources, actions, hooks: {}, components: {}, pageSurfaces },
    permissions: [...plan.permissions].toSorted(),
    ui: {},
    logic: {},
    pages,
    ...(storage ? { storage: { path: STORAGE_PATH, digest: digestJson(storage) } } : {}),
  };
  validateValue('feature-manifest', manifest);
  return {
    manifest,
    files: [{ path: 'manifest.json', text: stableJson(manifest) }, ...files],
    manifestDigest: digestJson(manifest),
  };
}
