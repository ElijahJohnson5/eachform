/**
 * Live read-only preview of a Studio draft's page (E4, ADR-0030), on the host's side: the draft
 * page's data, read with the host's own checks **as the signed-in administrator**, and nothing
 * else. The relay (`studio-preview-relay.ts`) hands over a page of the draft the engine lowered
 * and checked; here:
 *
 * - The request's host session must still be the Studio author (tenant and actor), an admin.
 * - The page's surface must be registered, its context must pass the surface's schema, and the
 *   surface's `authorize` must allow the admin to `open` the page; its audience applies too.
 * - Every resource must be registered, in the surface's allowlist and **authorable** in the
 *   capability catalog; it runs `authorize` then `resolve` as the admin, like a page.
 * - Records are read only from collections the **installed** revision stores, with the installed
 *   declaration (its access class and anchor), through the surface's access classes. A
 *   collection only the draft has holds no records yet: its lists are empty. The store handed
 *   to the page pipeline can only read: a create, update or save throws.
 * - Forms and actions are left out of the resolution: a preview never submits.
 * - A panel the draft puts in a host slot (Studio "Add something here") previews like that
 *   slot's panels: the context must pass the slot's schema, the slot must declare access
 *   classes (its records are read through them), and its resource allowlist applies. Slots
 *   have no `open` check; the access classes and resources still decide every read.
 *
 * A draft's region layout (ADR-0031) previews the same way, in place on the host page: the
 * region's own access classes and resource allowlist, its blocks re-checked; there is no page
 * `authorize` (the admin is on the host's page already).
 *
 * Nothing here logs a value: drops are logged by reason only (`eachform.studio.preview_*`),
 * never with the pipeline's `detail`. The data goes back to the relay, which answers the
 * admin's browser and nothing else.
 */

import {
  DEFAULT_QUERY_LIMIT,
  aggregateRecords,
  regionTreeProblems,
  validateValue,
} from '@eachform/protocol';
import type {
  CollectionDefinition,
  FeatureStorage,
  ResolvedPanel,
  SlotPanel,
  UiTree,
} from '@eachform/protocol';

import { DEFAULT_RESOURCE_TIMEOUT_MS, splitResolvedContext } from './browser-route.ts';
import { newTraceId } from './context.ts';
import type { TrustedContext } from './context.ts';
import type { JsonObject } from './json-data.ts';
import type { EachformLogger, LogFields } from './logger.ts';
import { pageAuthorized, pageScope } from './page-route.ts';
import type { PageDependencies } from './page-route.ts';
import { resolvePanels } from './panels.ts';
import type { PanelScope } from './panels.ts';
import type { CollectionStore, FeatureStore, StorageService } from './storage/feature-store.ts';

/** One page of a draft, as the authoring engine lowered it. */
export interface StudioPreviewPage {
  readonly feature: string;
  /** The page id (its panel id). */
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  /**
   * The page surface the draft puts it on (e.g. `custom.page`), or the slot of a panel
   * (`job.details.sidebar`); `null` when no saved plan says (a page a running turn just added):
   * the host's only page surface, if it has one.
   */
  readonly surface: string | null;
  readonly audience: readonly string[] | null;
  /** The lowered UI tree (validated here again). */
  readonly tree: unknown;
  /** Set for a region layout: `surface` then names the region (ADR-0031). */
  readonly region?: true;
}

export interface StudioPreviewRequest {
  /** The browser request: its host session must still be `author`. */
  readonly request: Request;
  /** The Studio session's tenant and actor (an admin). */
  readonly author: TrustedContext;
  readonly page: StudioPreviewPage;
  /** The route context to preview the page with (a hint, validated by the surface). */
  readonly pageContext: JsonObject;
  /** The installed revision's storage (`null`: nothing installed, so no records). */
  readonly installed: FeatureStorage | null;
  readonly signal: AbortSignal;
}

/** Why a preview is refused (the draft needs something a live preview may not read). */
export type StudioPreviewRefusal =
  | 'invalid_tree'
  | 'resource_not_authorable'
  | 'resource_not_allowed'
  | 'collection_not_allowed';

export type StudioPreviewResult =
  | { readonly kind: 'ok'; readonly page: { slug: string; title: string; panel: SlotPanel } }
  /** A region layout's preview: the panel the host page renders in place of the region. */
  | { readonly kind: 'region'; readonly region: { name: string; panel: SlotPanel } }
  /** Uniform: no such surface or record, not for this admin, or `authorize` said no. */
  | { readonly kind: 'not_found' }
  | { readonly kind: 'refused'; readonly code: StudioPreviewRefusal }
  /** The host session is no longer the Studio author. */
  | { readonly kind: 'context_changed' }
  | { readonly kind: 'unavailable' };

/** A host's live preview: the relay's `preview` option (`EachformServer.studioPreview`). */
export type StudioPreviewSource = (input: StudioPreviewRequest) => Promise<StudioPreviewResult>;

export interface StudioPreviewDeps {
  readonly pages: PageDependencies;
  readonly resolveContext: ((request: Request) => unknown) | undefined;
  /** Resource names the capability catalog marks authorable. */
  readonly authorableResources: () => ReadonlySet<string>;
}

const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A `slot.*` binding looked up in the page context (own members only), or a literal. */
function contextValue(expression: unknown, pageContext: JsonObject): unknown {
  if (!isObject(expression)) return expression;
  const path = expression['bind'];
  if (typeof path !== 'string' || !path.startsWith('slot.')) return null;
  let current: unknown = pageContext;
  for (const segment of path.slice('slot.'.length).split('.')) {
    if (!isObject(current) || !Object.hasOwn(current, segment)) return null;
    current = current[segment];
  }
  return current ?? null;
}

function scalar(value: unknown): string | number | boolean | undefined {
  // oxlint-disable-next-line typescript/no-misused-spread -- code points on purpose
  if (typeof value === 'string') return [...value].length <= 500 ? value : undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return typeof value === 'boolean' ? value : undefined;
}

/** What the preview reads: the resolution to run, and the lists that are empty by definition. */
interface PreviewReads {
  readonly panel: ResolvedPanel;
  /** Data keys of queries over collections nothing is stored in yet. */
  readonly empty: readonly string[];
}

/**
 * The tree's reads resolved for the page context the way the runtime resolves a page, reads
 * only; `not_found` when a record the page is about cannot exist (bad id, or a collection
 * nothing is stored in yet).
 */
function previewReads(
  page: StudioPreviewPage,
  tree: UiTree,
  pageContext: JsonObject,
  installed: FeatureStorage | null,
): PreviewReads | 'not_found' {
  const data: ResolvedPanel['data'] = {};
  const collections: Record<string, CollectionDefinition> = {};
  const empty: string[] = [];
  const stored = (name: string): CollectionDefinition | undefined =>
    installed && Object.hasOwn(installed.collections, name)
      ? installed.collections[name]
      : undefined;
  for (const [key, source] of Object.entries(tree.data)) {
    if (source === undefined) continue;
    if ('resource' in source) {
      const input = Object.fromEntries(
        Object.entries(source.input).map(([field, value]) => [
          field,
          contextValue(value, pageContext),
        ]),
      );
      data[key] = { resource: source.resource, input };
      continue;
    }
    if ('query' in source) {
      const { collection } = source.query;
      const declared = stored(collection);
      if (!declared) {
        empty.push(key);
        continue;
      }
      const where: Record<string, string | number | boolean> = {};
      for (const [field, expression] of Object.entries(source.query.where ?? {})) {
        const value = scalar(contextValue(expression, pageContext));
        if (value === undefined) return 'not_found';
        where[field] = value;
      }
      collections[collection] = declared;
      data[key] = {
        query: { collection, where, limit: source.query.limit ?? DEFAULT_QUERY_LIMIT },
      };
      continue;
    }
    const { collection } = source.record;
    const declared = stored(collection);
    const id = contextValue(source.record.id, pageContext);
    if (!declared || typeof id !== 'string' || !RECORD_ID.test(id)) return 'not_found';
    collections[collection] = declared;
    data[key] = { record: { collection, id } };
  }
  return {
    panel: {
      feature: page.feature,
      panelId: page.id,
      tree,
      data,
      ...(Object.keys(collections).length > 0 ? { collections } : {}),
    },
    empty,
  };
}

function refuseWrite(): never {
  throw new Error('a Studio preview cannot write');
}

/** The pipeline's feature stores, able to read only. */
function readOnlyStores(
  storage: Pick<StorageService, 'featureStore'> | undefined,
): Pick<StorageService, 'featureStore'> | undefined {
  if (!storage) return undefined;
  return {
    featureStore(context, feature): FeatureStore {
      const store = storage.featureStore(context, feature);
      return {
        feature: store.feature,
        tenantId: store.tenantId,
        collection(name): CollectionStore {
          const inner = store.collection(name);
          return {
            name: inner.name,
            get: (id) => inner.get(id),
            list: (options) => inner.list(options),
            findBy: (field, value, options) => inner.findBy(field, value, options),
            validate: (body) => inner.validate(body),
            create: refuseWrite,
            update: refuseWrite,
            save: refuseWrite,
          };
        },
      };
    },
  };
}

/** Drop reasons that mean "this admin may not see it", answered as a uniform not-found. */
const NOT_FOUND_REASONS = new Set([
  'unauthorized',
  'not_found',
  'record_unauthorized',
  'collection_not_granted',
]);
const REFUSALS: Readonly<Record<string, StudioPreviewRefusal>> = {
  resource_not_allowed_in_slot: 'resource_not_allowed',
  unknown_resource: 'resource_not_allowed',
  collection_without_access: 'collection_not_allowed',
  access_class_unknown: 'collection_not_allowed',
  operation_not_allowed: 'collection_not_allowed',
};

/**
 * The pipeline's logger for one preview: remembers why the panel dropped and forwards nothing
 * but the event and reason (the pipeline's `detail` and subject stay here).
 */
function captureDrops(): { logger: Required<EachformLogger>; reason: () => string | undefined } {
  let reason: string | undefined;
  const capture = (event: string, fields: LogFields): void => {
    if (event === 'eachform.slot.panel_dropped' && typeof fields['reason'] === 'string') {
      reason ??= fields['reason'];
    }
  };
  return {
    logger: { debug: capture, info: capture, warn: capture, error: capture },
    reason: () => reason,
  };
}

/** Resolves one draft page with live data, read only, for the Studio author (see the module). */
export async function resolveStudioPreview(
  deps: StudioPreviewDeps,
  input: StudioPreviewRequest,
): Promise<StudioPreviewResult> {
  const { page, author, pageContext } = input;
  const traceId = newTraceId();
  const log = (event: string, fields: LogFields): void =>
    deps.pages.logger.info(event, {
      traceId,
      feature: page.feature,
      page: page.id,
      surface: page.surface ?? '',
      ...fields,
    });
  const withheld = (reason: string, result: StudioPreviewResult): StudioPreviewResult => {
    log('eachform.studio.preview_withheld', { reason });
    return result;
  };

  // The host's own answer for this request, not the relay's: the same tenant and actor, an admin.
  let trusted: TrustedContext;
  let host: unknown;
  try {
    const resolved: unknown = deps.resolveContext ? await deps.resolveContext(input.request) : null;
    if (resolved === null || resolved === undefined) {
      return withheld('context_changed', { kind: 'context_changed' });
    }
    ({ trusted, host } = splitResolvedContext(resolved));
  } catch {
    return withheld('context_failed', { kind: 'unavailable' });
  }
  if (
    trusted.tenantId !== author.tenantId ||
    trusted.actor.id !== author.actor.id ||
    !trusted.actor.roles.includes('admin')
  ) {
    return withheld('context_changed', { kind: 'context_changed' });
  }

  const surfaces = [...deps.pages.pageSurfaces.values()];
  const region =
    page.region && page.surface !== null ? deps.pages.slots.get(page.surface) : undefined;
  const surface = page.region
    ? region?.region?.surface
    : page.surface === null
      ? surfaces.length === 1
        ? surfaces[0]
        : undefined
      : deps.pages.pageSurfaces.get(page.surface);
  // A panel in a host slot: only a slot whose records go through access classes.
  const slot =
    surface === undefined && page.surface !== null ? deps.pages.slots.get(page.surface) : undefined;
  const panelSlot = slot && (slot.accessClasses?.size ?? 0) > 0 ? slot : undefined;
  const schema = surface?.context ?? panelSlot?.context;
  if (!schema || schema.check(pageContext)) {
    return withheld('surface', { kind: 'not_found' });
  }
  let tree: UiTree;
  try {
    validateValue('ui-tree', page.tree);
    tree = page.tree;
  } catch {
    return withheld('invalid_tree', { kind: 'refused', code: 'invalid_tree' });
  }
  if (region?.region && regionTreeProblems(tree, { blocks: region.region.blocks }).length > 0) {
    return withheld('invalid_tree', { kind: 'refused', code: 'invalid_tree' });
  }
  const authorable = deps.authorableResources();
  for (const source of Object.values(tree.data)) {
    if (source !== undefined && 'resource' in source && !authorable.has(source.resource)) {
      return withheld('resource_not_authorable', {
        kind: 'refused',
        code: 'resource_not_authorable',
      });
    }
  }
  if (page.audience !== null && !page.audience.some((role) => trusted.actor.roles.includes(role))) {
    return withheld('audience', { kind: 'not_found' });
  }
  const reads = previewReads(page, tree, pageContext, input.installed);
  if (reads === 'not_found') return withheld('record', { kind: 'not_found' });

  // A region has no page `authorize`: the admin is on the host's page already.
  if (surface && page.region !== true) {
    const allowed = await pageAuthorized(deps.pages, surface, {
      context: trusted,
      host,
      feature: page.feature,
      page: page.id,
      slug: page.slug,
      operation: 'open',
      traceId,
    });
    if (!allowed) return withheld('unauthorized', { kind: 'not_found' });
  }

  const drops = captureDrops();
  const pipeline: PageDependencies = {
    ...deps.pages,
    storage: readOnlyStores(deps.pages.storage),
    logger: drops.logger,
  };
  let scope: PanelScope;
  if (surface) {
    scope = pageScope(pipeline, surface, pageContext, trusted, host, traceId);
  } else if (panelSlot) {
    scope = {
      deps: pipeline,
      slot: panelSlot,
      slotContext: pageContext,
      context: trusted,
      host,
      traceId,
      resourceTimeoutMs: deps.pages.options.resourceTimeoutMs ?? DEFAULT_RESOURCE_TIMEOUT_MS,
    };
  } else {
    return withheld('surface', { kind: 'not_found' });
  }
  const [served] = await resolvePanels(scope, [reads.panel]);
  if (!served) {
    const reason = drops.reason() ?? 'internal_error';
    const refusal = REFUSALS[reason];
    if (refusal) return withheld(reason, { kind: 'refused', code: refusal });
    return withheld(
      reason,
      NOT_FOUND_REASONS.has(reason) ? { kind: 'not_found' } : { kind: 'unavailable' },
    );
  }
  const data = { ...served.data };
  for (const key of reads.empty) {
    const source = tree.data[key];
    const aggregate = source && 'query' in source ? source.query.aggregate : undefined;
    data[key] =
      aggregate === undefined
        ? { items: [], truncated: false }
        : aggregateRecords(aggregate, [], false);
  }
  if (page.region && surface !== undefined) {
    log('eachform.studio.preview_served', {});
    return { kind: 'region', region: { name: surface.name, panel: { ...served, data } } };
  }
  const view = { slug: page.slug, title: page.title, panel: { ...served, data } };
  try {
    validateValue('page-response', { page: view });
  } catch {
    return withheld('invalid_page', { kind: 'unavailable' });
  }
  log('eachform.studio.preview_served', {});
  return { kind: 'ok', page: view };
}
