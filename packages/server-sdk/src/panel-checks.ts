// Panel checks before any host code runs, and record authorization (slot records and page
// access classes).

import type {
  Aggregate,
  DataRequest,
  ResolvedPanel,
  ResolvedQuery,
  ResolvedRecord,
} from '@eachform/protocol';

import { withTimeout } from './async.ts';
import { Denied } from './denied.ts';
import type { JsonObject } from './json-data.ts';
import { movableBoards } from './panel-boards.ts';
import { PanelDrop, accessSurface } from './panel-scope.ts';
import type { PanelScope } from './panel-scope.ts';
import { queryOrder } from './query-order.ts';
import type { RecordOrder } from './query-order.ts';
import type { RecordOperation, RegisteredAccessClass, RegisteredSlot } from './registry.ts';
import { StorageError } from './storage/errors.ts';
import type { FeatureStore } from './storage/feature-store.ts';

interface ResourceEntry {
  readonly kind: 'resource';
  readonly key: string;
  readonly call: DataRequest;
}

interface RecordEntry {
  readonly kind: 'record';
  readonly key: string;
  readonly record: ResolvedRecord;
}

interface QueryEntry {
  readonly kind: 'query';
  readonly key: string;
  readonly query: ResolvedQuery;
  /** The tree's `orderBy` for this key (ADR-0035); creation order without one. */
  readonly order: RecordOrder | undefined;
  /**
   * An aggregate query's measures (ADR-0036), from the panel's tree: literal, so the runtime
   * passes them in the tree, not in the resolved query.
   */
  readonly aggregate?: Aggregate;
}

/** How a page reaches one collection: the access class and the anchor field. */
export interface PageAccess {
  readonly accessClass: RegisteredAccessClass;
  readonly anchor: string;
}

export interface CheckedPanel {
  readonly entries: readonly (ResourceEntry | RecordEntry | QueryEntry)[];
  /** For a page panel: the access of every collection it uses. */
  readonly access: ReadonlyMap<string, PageAccess>;
  /** The slot's record authorization, when the panel reads or saves records. */
  readonly records: NonNullable<RegisteredSlot['records']> | undefined;
  /** The panel feature's store for the trusted tenant and actor, when the panel reads records. */
  readonly store: FeatureStore | undefined;
}

/**
 * Every host-side check on a panel's references, before any host code or storage call.
 *
 * @throws {PanelDrop}
 */
export function checkPanel(scope: PanelScope, panel: ResolvedPanel): CheckedPanel {
  const { deps, slot } = scope;
  const surface = accessSurface(scope);
  // The host decides what a slot may trigger, whatever the runtime asks for.
  for (const [name, resolved] of Object.entries(panel.actions ?? {})) {
    if (!slot.actions.has(name))
      throw new PanelDrop('action_not_allowed_in_slot', { action: name });
    const registered = deps.actions?.get(name);
    if (!registered) throw new PanelDrop('unknown_action', { action: name });
    if (registered.version !== resolved?.version) {
      throw new PanelDrop('action_version_mismatch', { action: name });
    }
  }

  const entries: (ResourceEntry | RecordEntry | QueryEntry)[] = [];
  for (const [key, request] of Object.entries(panel.data)) {
    // Parsed JSON never holds `undefined`; the index signature only allows it.
    if (request === undefined) throw new Error(`data.${key} is undefined`);
    if ('record' in request) {
      entries.push({ kind: 'record', key, record: request.record });
      continue;
    }
    if ('query' in request) {
      // Queries list records through an access class: on pages, and in slots that have some.
      if (!surface) throw new PanelDrop('queries_not_allowed_in_slot');
      const source = Object.hasOwn(panel.tree.data, key) ? panel.tree.data[key] : undefined;
      const aggregate = source && 'query' in source ? source.query.aggregate : undefined;
      entries.push({
        kind: 'query',
        key,
        query: request.query,
        order: queryOrder(panel, key),
        ...(aggregate === undefined ? {} : { aggregate }),
      });
      continue;
    }
    if (!slot.resources.has(request.resource)) {
      throw new PanelDrop('resource_not_allowed_in_slot', { resource: request.resource });
    }
    if (!deps.resources.has(request.resource)) {
      throw new PanelDrop('unknown_resource', { resource: request.resource });
    }
    entries.push({ kind: 'resource', key, call: request });
  }

  // Every collection the panel uses, with its operations (a form saves only one of its record
  // sources, or creates a record).
  const used = new Map<string, Set<RecordOperation>>();
  const use = (collection: string, operation: RecordOperation): void => {
    const operations = used.get(collection) ?? new Set<RecordOperation>();
    operations.add(operation);
    used.set(collection, operations);
  };
  for (const entry of entries) {
    if (entry.kind === 'record') use(entry.record.collection, 'read');
    if (entry.kind === 'query') use(entry.query.collection, 'list');
  }
  for (const form of Object.values(panel.forms ?? {})) {
    if (form?.saveRecord) use(form.saveRecord.collection, 'update');
    for (const step of form?.steps ?? []) {
      if (step.transition) use(step.transition.collection, 'transition');
    }
    if (form?.createRecord) {
      if (!scope.page) throw new PanelDrop('creates_not_allowed_in_slot');
      use(form.createRecord.collection, 'create');
    }
  }
  // A board's moves (ADR-0038) transition records of its query's collection, when the query
  // reads stored records (a Studio preview leaves a draft-only collection's list empty).
  for (const { board, collection } of movableBoards(panel.tree)) {
    if (Object.hasOwn(panel.data, board.source)) use(collection, 'transition');
  }
  const access = new Map<string, PageAccess>();
  if (used.size === 0) return { entries, access, records: undefined, store: undefined };

  // The runtime carries exactly the granted collections a panel uses; re-checked here.
  const granted = Object.keys(panel.collections ?? {});
  for (const collection of used.keys()) {
    if (!granted.includes(collection)) {
      throw new PanelDrop('collection_not_granted', { collection });
    }
  }
  // Deny by default: the host must say how records here are authorized. On a page every
  // collection goes through an access class; in a slot, a collection that names one of the
  // slot's access classes does, and any other keeps the slot's record rule.
  const records = scope.page ? undefined : slot.records;
  let legacy = false;
  for (const [collection, operations] of used) {
    const declared = panel.collections?.[collection]?.access;
    if (surface && (scope.page || declared)) {
      if (!declared) throw new PanelDrop('collection_without_access', { collection });
      const accessClass = surface.accessClasses.get(declared.class);
      if (!accessClass) {
        throw new PanelDrop('access_class_unknown', { collection, detail: declared.class });
      }
      for (const operation of operations) {
        if (!accessClass.operations.has(operation)) {
          throw new PanelDrop('operation_not_allowed', { collection, detail: operation });
        }
      }
      access.set(collection, { accessClass, anchor: declared.anchor });
      continue;
    }
    // A list goes through an access class only.
    if (operations.has('list')) throw new PanelDrop('queries_not_allowed_in_slot');
    if (!records) throw new PanelDrop('records_not_allowed_in_slot');
    // The host's own allowlist, whatever the runtime says (WP-P2R finding 6).
    if (records.collections && !records.collections.has(`${panel.feature}\n${collection}`)) {
      throw new PanelDrop('collection_not_allowed_in_slot', { collection });
    }
    legacy = true;
  }
  if (!deps.storage) throw new PanelDrop('storage_not_configured');
  let store: FeatureStore;
  try {
    // Feature from the authenticated resolution, tenant and actor from `resolveContext`.
    store = deps.storage.featureStore(scope.context, {
      id: panel.feature,
      storage: { protocol: 1, collections: panel.collections ?? {} },
      grantedCollections: granted,
    });
  } catch (error) {
    if (!(error instanceof StorageError)) throw error;
    throw new PanelDrop('invalid_collection', { detail: error.code });
  }
  return { entries, access, records: legacy ? records : undefined, store };
}

/**
 * Asks a page's access class whether this actor may perform `operation` on records of
 * `collection` anchored to `anchor`: the class's roles for the operation first (any one), then
 * its `authorize` within the per-call deadline, allowed only by exactly `true`.
 *
 * @throws {PanelDrop} `record_unauthorized`, `record_authorize_failed` or
 *   `record_authorize_timeout`
 */
export async function authorizeAccess(
  scope: PanelScope,
  feature: string,
  collection: string,
  access: PageAccess,
  operation: RecordOperation,
  anchor: string | null,
  recordId?: string,
): Promise<void> {
  const { accessClass } = access;
  const surface = accessSurface(scope)?.name;
  if (surface === undefined || !accessClass.operations.has(operation)) {
    throw new PanelDrop('record_unauthorized', { collection, detail: operation });
  }
  const roles = accessClass.roles.get(operation);
  if (roles && !roles.some((role) => scope.context.actor.roles.includes(role))) {
    throw new PanelDrop('record_unauthorized', { collection, detail: `${operation} role` });
  }
  const allowed = await withTimeout(
    scope.resourceTimeoutMs,
    async (signal) => {
      try {
        return await accessClass.authorize({
          tenantId: scope.context.tenantId,
          actor: scope.context.actor,
          context: scope.context,
          host: scope.host,
          surface,
          feature,
          collection,
          operation,
          anchor,
          ...(recordId === undefined ? {} : { recordId }),
          traceId: scope.traceId,
          signal,
        });
      } catch (error) {
        throw new PanelDrop('record_authorize_failed', {
          collection,
          detail: error instanceof Error ? error.name : typeof error,
        });
      }
    },
    () => new PanelDrop('record_authorize_timeout', { collection }),
  );
  if (allowed !== true) {
    const said = Denied.is(allowed) ? allowed.reason : undefined;
    throw new PanelDrop('record_unauthorized', { collection, detail: operation }, said);
  }
}

/** The access of a collection a checked page panel uses (checkPanel recorded every one). */
export function pageAccess(checked: CheckedPanel, collection: string): PageAccess {
  const access = checked.access.get(collection);
  if (!access) throw new PanelDrop('collection_without_access', { collection });
  return access;
}

/** The anchor a stored record body holds, when it is a string. */
export function anchorOf(record: { readonly body: JsonObject }, field: string): string | null {
  const value = record.body[field];
  return typeof value === 'string' ? value : null;
}

/**
 * Asks the slot's `records.authorize` whether this actor may `access` the record, within the
 * per-call deadline. Allowed only by exactly `true`.
 *
 * @throws {PanelDrop} `record_unauthorized`, `record_authorize_failed` or
 *   `record_authorize_timeout`
 */
export async function authorizeRecord(
  scope: PanelScope,
  records: NonNullable<RegisteredSlot['records']>,
  feature: string,
  record: ResolvedRecord,
  access: 'read' | 'write',
): Promise<void> {
  const { collection, id } = record;
  const allowed = await withTimeout(
    scope.resourceTimeoutMs,
    async (signal) => {
      try {
        return await records.authorize({
          tenantId: scope.context.tenantId,
          actor: scope.context.actor,
          context: scope.context,
          host: scope.host,
          feature,
          collection,
          id,
          access,
          slot: scope.slot.name,
          traceId: scope.traceId,
          signal,
        });
      } catch (error) {
        throw new PanelDrop('record_authorize_failed', {
          collection,
          detail: error instanceof Error ? error.name : typeof error,
        });
      }
    },
    () => new PanelDrop('record_authorize_timeout', { collection }),
  );
  if (allowed !== true) throw new PanelDrop('record_unauthorized', { collection });
}
