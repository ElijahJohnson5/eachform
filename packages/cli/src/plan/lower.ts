/**
 * Deterministic lowering of a checked FeaturePlanV1 into an ordinary feature bundle (ADR-0015):
 * a `feature-manifest` with `pages` and one `ui-tree` per page. Nothing here is a new trust path:
 * the bundle installs through the local config, `eachform dev pin` and the runtime's bundle
 * verification exactly like a hand-written one.
 *
 * Mapping (generic, never per feature):
 *
 * - The view's source is the tree's one data source `view`: `{ resource, input }`, with literal
 *   inputs as literals and route context inputs as `slot.<path>` bindings (a page's route
 *   context binds like a slot context).
 * - `list`: a `list` node over `data.view.<items>`; each element renders its fields. `detail`:
 *   the fields of `data.view`.
 * - Fields: `text` fields form one `keyValue`; each `badge` field is a muted label and a badge.
 *   Output fields bind to `item.<path>` (lists) or `data.view.<path>`, context fields to
 *   `slot.<path>`, literals stay literals.
 * - Ranges are `^<catalog version>` of each capability used; permissions are the plan's.
 *
 * Same plan and catalog, same bytes: JSON is written in RFC 8785 member order, pretty-printed,
 * and every digest is over the canonical form.
 */

import { canonicalize, digestJson, validateValue } from '@eachform/protocol';
import type {
  CapabilityCatalog,
  FeatureManifest,
  FeaturePlan,
  PlanBinding,
  DisplayField,
  UiTree,
} from '@eachform/protocol';

import { bindingKind } from './binding.ts';

/** One file of a lowered bundle: a path inside the bundle and its exact text. */
export interface LoweredFile {
  readonly path: string;
  readonly text: string;
}

/** Result of {@link lowerPlan}. */
export interface LoweredBundle {
  readonly manifest: FeatureManifest;
  /** `manifest.json` first, then `pages/<id>.json` in page-id order. */
  readonly files: readonly LoweredFile[];
  /** Canonical digest of the manifest (what `eachform dev pin` records). */
  readonly manifestDigest: string;
}

/** Pretty JSON in canonical member order, with a final newline. */
export function stableJson(value: unknown): string {
  return `${JSON.stringify(JSON.parse(canonicalize(value)), null, 2)}\n`;
}

function expression(binding: PlanBinding, prefix: string): unknown {
  const bound = bindingKind(binding);
  if (bound.kind === 'const') return bound.value;
  if (bound.kind === 'context') return { bind: `slot.${bound.path}` };
  return { bind: `${prefix}.${bound.path}` };
}

/** The node showing `fields` with output bindings under `prefix`. */
function fieldsNode(fields: readonly DisplayField[], prefix: string): unknown {
  const children: unknown[] = [];
  let rows: unknown[] = [];
  const flush = (): void => {
    if (rows.length > 0) children.push({ type: 'keyValue', items: rows });
    rows = [];
  };
  for (const field of fields) {
    const value = expression(field.value, prefix);
    if (field.display === 'badge') {
      flush();
      children.push({
        type: 'stack',
        gap: 'sm',
        children: [
          { type: 'text', value: field.label, tone: 'muted' },
          { type: 'badge', value },
        ],
      });
    } else {
      rows.push({ label: field.label, value });
    }
  }
  flush();
  return children.length === 1 ? children[0] : { type: 'stack', gap: 'sm', children };
}

/** The UI tree of one planned page. */
export function pageTree(page: NonNullable<FeaturePlan['pages'][string]>): UiTree {
  const { view } = page;
  const input = Object.fromEntries(
    Object.entries(view.source.input).flatMap(([field, binding]) =>
      binding === undefined ? [] : [[field, expression(binding, 'data.view')]],
    ),
  );
  const root =
    view.kind === 'list'
      ? {
          type: 'list',
          items: { bind: `data.view.${view.items ?? ''}` },
          item: fieldsNode(view.fields, 'item'),
        }
      : fieldsNode(view.fields, 'data.view');
  const tree = {
    protocol: 1,
    data: { view: { resource: view.source.resource, input } },
    root,
  };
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
  const pageSurfaces: Record<string, string> = {};
  const pages: NonNullable<FeatureManifest['pages']> = {};
  const files: LoweredFile[] = [];
  for (const [id, page] of Object.entries(plan.pages).toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    if (page === undefined) continue;
    resources[page.view.source.resource] = range(`resource:${page.view.source.resource}`);
    pageSurfaces[page.surface] = range(`pageSurface:${page.surface}`);
    const tree = pageTree(page);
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
  const titles = Object.values(plan.pages).flatMap((page) => (page ? [page.title] : []));
  const manifest: FeatureManifest = {
    protocol: 1,
    id: plan.feature.id,
    version: plan.feature.version,
    description: plan.feature.description ?? `Pages: ${titles.join(', ')}.`,
    requires: { slots: {}, resources, actions: {}, hooks: {}, components: {}, pageSurfaces },
    permissions: [...plan.permissions].toSorted(),
    ui: {},
    logic: {},
    pages,
  };
  validateValue('feature-manifest', manifest);
  return {
    manifest,
    files: [{ path: 'manifest.json', text: stableJson(manifest) }, ...files],
    manifestDigest: digestJson(manifest),
  };
}
