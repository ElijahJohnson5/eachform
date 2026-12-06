// Installed feature panels of the fake runtime and how it resolves them for one slot call.

import { DEFAULT_QUERY_LIMIT, canonicalize, collectBoards } from '@eachform/protocol';
import type {
  CollectionDefinition,
  FeatureStorage,
  ResolvedAction,
  ResolvedForm,
  ResolvedPanel,
  ResolvedRecord,
  UiNode,
  UiTree,
} from '@eachform/protocol';

import { fakeSteps } from './fake-runtime-steps.ts';

/**
 * A feature panel as installed: what the runtime loads from a bundle, before it resolves the
 * panel for one slot call.
 */
export interface FakeInstalledPanel {
  readonly feature: string;
  readonly panelId: string;
  readonly tree: UiTree;
  /** The feature's storage (manifest `storage`): needed when the tree reads or writes records. */
  readonly storage?: FeatureStorage;
  /**
   * Collections the tenant's installation grants (`local-installation-config` `collections`).
   * As in the runtime, absent means none: a panel that reads or saves an ungranted collection
   * is withheld.
   */
  readonly grantedCollections?: readonly string[];
  /**
   * Record operations the installation grants per collection (`collectionOperations`). As in
   * the runtime, a panel that performs an operation on a collection with `access` that is not
   * listed here is withheld; absent means none.
   */
  readonly collectionOperations?: Readonly<Record<string, readonly string[]>>;
  /** Contract version of each action the tree triggers. Default `1.0.0`. */
  readonly actionVersions?: Readonly<Record<string, string>>;
}

/**
 * A panel the fake serves: a canonical `slot-resolution` panel exactly as given (it has `data`),
 * or an installed panel it resolves per call ({@link resolveInstalledPanel}).
 */
export type FakePanel = ResolvedPanel | FakeInstalledPanel;

const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `{ [name]: value }` when `value` has members, else nothing (omitted when empty). */
function nonEmpty<T extends object>(name: string, value: T): Record<string, T> {
  return Object.keys(value).length > 0 ? { [name]: value } : {};
}

/** A substituted query or create value: a string (at most 500 code points), number or boolean. */
function scalarValue(value: unknown): string | number | boolean | undefined {
  // oxlint-disable-next-line typescript/no-misused-spread -- code points on purpose
  if (typeof value === 'string') return [...value].length <= 500 ? value : undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return typeof value === 'boolean' ? value : undefined;
}

/** `slot.*` bindings and literals substituted into scalars, or `undefined` if one is not. */
function scalars(
  expressions: Readonly<Record<string, unknown>> | undefined,
  slotContext: Readonly<Record<string, unknown>>,
): Record<string, string | number | boolean> | undefined {
  const out: Record<string, string | number | boolean> = {};
  for (const [field, expression] of Object.entries(expressions ?? {})) {
    const value = scalarValue(slotValue(expression, slotContext));
    if (value === undefined) return undefined;
    out[field] = value;
  }
  return out;
}

/** A `slot.*` binding looked up in the slot context: own members only, missing gives `null`. */
function slotValue(expression: unknown, slotContext: Readonly<Record<string, unknown>>): unknown {
  if (!isRecord(expression)) return expression;
  const path: unknown = isRecord(expression) ? expression['bind'] : undefined;
  if (typeof path !== 'string' || !path.startsWith('slot.')) return null;
  let current: unknown = slotContext;
  for (const segment of path.slice('slot.'.length).split('.')) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) {
      return null;
    }
    current = current[segment];
  }
  return current ?? null;
}

/** The forms and buttons of a tree, in document order. */
function triggers(node: UiNode, out: UiNode[] = []): UiNode[] {
  if (node.type === 'form' || node.type === 'button') out.push(node);
  if (node.type === 'form') return out;
  else if (node.type === 'stack') for (const child of node.children) triggers(child, out);
  else if (node.type === 'when') {
    triggers(node.then, out);
    if (node.else) triggers(node.else, out);
  } else if (node.type === 'list') triggers(node.item, out);
  return out;
}

/**
 * Resolves an installed panel for one slot context the way the runtime does
 * (`protocol/README.md`, "Slot resolutions"), or returns `null` when the runtime would withhold
 * it (a record id that does not substitute to a record id, or a collection the installation does
 * not grant in `grantedCollections`). Members without content are
 * omitted, so a Phase 1 tree resolves to exactly the Phase 1 panel shape.
 *
 * @throws {Error} when the tree names a collection `storage` does not declare (the runtime
 *   refuses such a bundle at load)
 */
export function resolveInstalledPanel(
  panel: FakeInstalledPanel,
  slotContext: Readonly<Record<string, unknown>>,
): ResolvedPanel | null {
  const data: ResolvedPanel['data'] = {};
  const collections: Record<string, CollectionDefinition> = {};
  const reads = new Map<string, ResolvedRecord>();
  // The runtime withholds a panel that uses a collection the installation does not grant, or
  // performs an operation on a collection with `access` that `collectionOperations` omits.
  const use = (collection: string, operation: string): boolean => {
    const declared = panel.storage?.collections[collection];
    if (!declared) throw new Error(`fake panel: collection ${collection} is not in its storage`);
    if (!(panel.grantedCollections ?? []).includes(collection)) return false;
    if (
      declared.access !== undefined &&
      !(panel.collectionOperations?.[collection] ?? []).includes(operation)
    ) {
      return false;
    }
    collections[collection] = declared;
    return true;
  };
  for (const [key, source] of Object.entries(panel.tree.data)) {
    if (source === undefined) continue;
    if ('resource' in source) {
      const input = Object.fromEntries(
        Object.entries(source.input).map(([field, value]) => [
          field,
          slotValue(value, slotContext),
        ]),
      );
      data[key] = { resource: source.resource, input };
      continue;
    }
    if ('query' in source) {
      const { collection } = source.query;
      if (!use(collection, 'list')) return null;
      const where = scalars(source.query.where, slotContext);
      if (where === undefined) return null;
      data[key] = {
        query: { collection, where, limit: source.query.limit ?? DEFAULT_QUERY_LIMIT },
      };
      continue;
    }
    const { collection } = source.record;
    if (!use(collection, 'read')) return null;
    const id = slotValue(source.record.id, slotContext);
    if (typeof id !== 'string' || !RECORD_ID.test(id)) return null;
    const record = { collection, id };
    data[key] = { record };
    reads.set(canonicalize(source.record), record);
  }
  const forms: Record<string, ResolvedForm> = {};
  const actions: Record<string, ResolvedAction> = {};
  const version = (name: string): ResolvedAction => ({
    version: panel.actionVersions?.[name] ?? '1.0.0',
  });
  for (const node of triggers(panel.tree.root)) {
    if (node.type === 'button') {
      actions[node.action] = version(node.action);
    } else if (node.type === 'form') {
      const { saveRecord, createRecord, thenAction } = node.submit;
      const saved = saveRecord === undefined ? undefined : reads.get(canonicalize(saveRecord));
      if (saved && !use(saved.collection, 'update')) return null;
      let created: ResolvedForm['createRecord'];
      if (createRecord) {
        if (!use(createRecord.collection, 'create')) return null;
        const set = scalars(createRecord.set, slotContext);
        if (set === undefined) return null;
        created = { collection: createRecord.collection, set };
      }
      const steps = node.submit.steps
        ? fakeSteps(panel.tree, node.submit, reads, use, (name) => {
            actions[name] = version(name);
          })
        : undefined;
      if (steps === null) return null;
      forms[node.id] = {
        ...(steps ? { steps } : {}),
        ...(saved ? { saveRecord: saved } : {}),
        ...(created ? { createRecord: created } : {}),
        ...(thenAction ? { thenAction: thenAction.name } : {}),
      };
      if (thenAction) actions[thenAction.name] = version(thenAction.name);
    }
  }
  // A board's moves (ADR-0038) are the `transition` operation on its query's collection.
  for (const board of collectBoards(panel.tree.root)) {
    const source = panel.tree.data[board.source];
    if (board.moves === undefined || source === undefined || !('query' in source)) continue;
    if (!use(source.query.collection, 'transition')) return null;
  }
  return {
    feature: panel.feature,
    panelId: panel.panelId,
    tree: panel.tree,
    data,
    ...nonEmpty('collections', collections),
    ...nonEmpty('forms', forms),
    ...nonEmpty('actions', actions),
  };
}

/**
 * A fake page's place among the tenant's pages of its feature (ADR-0039), as the runtime serves
 * it: the pages above it, top first, and the parent of every such page that has one.
 */
export function fakePagePlace(
  pages: readonly {
    readonly slug: string;
    readonly title: string;
    readonly parent?: string;
    readonly panel: { readonly feature: string };
  }[],
  page: {
    readonly slug: string;
    readonly parent?: string;
    readonly panel: { readonly feature: string };
  },
): {
  trail?: [{ slug: string; title: string }, ...{ slug: string; title: string }[]];
  parents?: Record<string, string>;
} {
  const feature = pages.filter((other) => other.panel.feature === page.panel.feature);
  const trail: { slug: string; title: string }[] = [];
  let up = page.parent;
  while (up !== undefined && trail.length < 2) {
    const above = feature.find((other) => other.slug === up);
    if (above === undefined) break;
    trail.unshift({ slug: above.slug, title: above.title });
    up = above.parent;
  }
  const parents: Record<string, string> = {};
  for (const other of feature) if (other.parent !== undefined) parents[other.slug] = other.parent;
  const [first, ...rest] = trail;
  return {
    ...(first === undefined ? {} : { trail: [first, ...rest] }),
    ...(Object.keys(parents).length === 0 ? {} : { parents }),
  };
}
