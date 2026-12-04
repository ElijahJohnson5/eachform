/**
 * Turning an authenticated `slot-resolution` panel into a `slot-response` panel, shared by the
 * slot route and the submit route (which refreshes the panel it wrote to).
 *
 * The runtime's resolution was validated as a protocol document before it gets here
 * (`resolveSlot`): its record reads name collections the panel carries, its forms fit those
 * collections (`checkTreeStorage`), its ids are record ids, its `forms` and `actions` are exactly
 * what the tree uses. Per panel, before any host code runs ({@link checkPanel}), the SDK adds the
 * host's own checks: every resource is in the slot's resource allowlist and registered; every
 * action the panel may trigger is in the slot's action allowlist and registered with the
 * version the runtime resolved; storage is configured when the panel reads records. Then,
 * bounded (per-request budget, concurrency limit, per-call deadline): resources run `authorize`
 * then `resolve`, and record reads go through the feature store ({@link StorageService}) scoped
 * to (app, environment, **trusted tenant**, **the panel's feature**, collection, id). A record
 * binds as the protocol `feature-record` (system fields and `body`) or `null`. Any failure drops
 * the whole panel; the browser never gets partial data.
 *
 * Records are host-authorized (WP-P2R finding 2, ADR-0012): a panel that reads or saves a record
 * renders only in a slot registered with `records.authorize`, only for collections the runtime
 * granted (the panel's `collections`) and, when the slot lists them, the slot's allowed
 * (feature, collection) pairs; every read asks `authorize` (exactly `true`, per-call deadline)
 * before the store is touched.
 *
 * Pages reach records through the page surface's **access classes** instead (ADR-0016): every
 * collection a page panel reads, lists, creates in or updates must declare `access` naming a
 * class registered on the surface that allows the operation; each list asks the class for
 * `list` (with the query's anchor, if it filters on it), each record read and each listed record
 * for `read` with the record's stored anchor (a list keeps only the records allowed, in
 * (createdAt, id) order, bounded). A record a page reads that does not exist or may not be read
 * drops the page panel, so the page is the same not-found as one that does not exist.
 */

import type {
  ButtonNode,
  CheckboxNode,
  DataRequest,
  FeatureRecord,
  FormNode,
  NumberInputNode,
  ResolvedPanel,
  ResolvedQuery,
  ResolvedRecord,
  SelectNode,
  SlotPanel,
  TextInputNode,
  UiNode,
} from '@eachform/protocol';

import { Limiter, withTimeout } from './async.ts';
import { Authorized } from './authorized.ts';
import {
  DEFAULT_MAX_CONCURRENT_RESOURCE_CALLS,
  DEFAULT_MAX_RESOURCE_CALLS,
} from './browser-route.ts';
import type { SlotHandlerDependencies } from './browser-route.ts';
import { newDiagnosticId } from './context.ts';
import type { TrustedContext } from './context.ts';
import { NotJsonError, isJsonObject, toJsonData } from './json-data.ts';
import type { JsonObject, JsonValue } from './json-data.ts';
import { describeError } from './logger.ts';
import type { LogFields } from './logger.ts';
import type {
  RecordOperation,
  RegisteredAccessClass,
  RegisteredPageSurface,
  RegisteredSlot,
} from './registry.ts';
import { StorageError } from './storage/errors.ts';
import type { FeatureStore } from './storage/feature-store.ts';
import { protocolRecord } from './storage/record.ts';
import type { FeatureRecord as StoredRecord } from './storage/record.ts';

export type DropReason =
  | 'unknown_resource'
  | 'resource_not_allowed_in_slot'
  | 'invalid_resource_input'
  | 'unauthorized'
  | 'not_found'
  | 'authorize_failed'
  | 'resolve_failed'
  | 'resource_timeout'
  | 'invalid_resource_output'
  | 'resource_budget_exceeded'
  | 'unknown_action'
  | 'action_not_allowed_in_slot'
  | 'action_version_mismatch'
  | 'storage_not_configured'
  | 'invalid_collection'
  | 'record_read_failed'
  | 'record_timeout'
  | 'records_not_allowed_in_slot'
  | 'collection_not_allowed_in_slot'
  | 'collection_not_granted'
  | 'record_unauthorized'
  | 'record_authorize_failed'
  | 'record_authorize_timeout'
  | 'queries_not_allowed_in_slot'
  | 'creates_not_allowed_in_slot'
  | 'collection_without_access'
  | 'access_class_unknown'
  | 'operation_not_allowed';

interface DropSubject {
  readonly resource?: string;
  readonly action?: string;
  readonly collection?: string;
  readonly detail?: string;
}

export class PanelDrop extends Error {
  readonly reason: DropReason;
  readonly subject: DropSubject;

  constructor(reason: DropReason, subject: DropSubject = {}) {
    super(reason);
    this.reason = reason;
    this.subject = subject;
  }
}

export interface PanelScope {
  readonly deps: SlotHandlerDependencies;
  readonly slot: RegisteredSlot;
  /** Validated against the slot's context schema; the runtime resolved with the same value. */
  readonly slotContext: Readonly<Record<string, unknown>>;
  readonly context: TrustedContext;
  /** The host's own object from `resolveContext`; only ever passed to host code. */
  readonly host: unknown;
  readonly traceId: string;
  readonly resourceTimeoutMs: number;
  /** Set for a page panel: records go through this surface's access classes. */
  readonly page?: RegisteredPageSurface | undefined;
}

// --- Trees and expressions ----------------------------------------------------------------------

/** A form field node. */
export type FieldNode = CheckboxNode | TextInputNode | NumberInputNode | SelectNode;

/** The child nodes of a node, in document order. */
function childNodes(node: UiNode): readonly UiNode[] {
  switch (node.type) {
    case 'stack':
    case 'form':
      return node.children;
    case 'when':
      return node.else === undefined ? [node.then] : [node.then, node.else];
    case 'list':
      return [node.item];
    default:
      return [];
  }
}

/** Visits every node of a (validated) tree depth-first. */
export function walkTree(root: UiNode, visit: (node: UiNode) => void): void {
  const go = (node: UiNode): void => {
    visit(node);
    for (const child of childNodes(node)) go(child);
  };
  go(root);
}

/** The form with `id` in a validated tree. */
export function findForm(root: UiNode, id: string): FormNode | undefined {
  let found: FormNode | undefined;
  walkTree(root, (node) => {
    if (found === undefined && node.type === 'form' && node.id === id) found = node;
  });
  return found;
}

/** The button with `id` in a validated tree. */
export function findButton(root: UiNode, id: string): ButtonNode | undefined {
  let found: ButtonNode | undefined;
  walkTree(root, (node) => {
    if (found === undefined && node.type === 'button' && node.id === id) found = node;
  });
  return found;
}

/** The field nodes of a form, in document order. */
export function formFields(form: FormNode): FieldNode[] {
  const fields: FieldNode[] = [];
  walkTree(form, (node) => {
    if (node.type === 'checkbox' || node.type === 'input' || node.type === 'select') {
      fields.push(node);
    }
  });
  return fields;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Evaluates a literal or `{ bind: 'root.a.b' }` against `sources` (`slot`, `data`, `form`): own
 * members only, a missing value is `null`, as the renderer does.
 */
export function evaluate(
  expression: unknown,
  sources: Readonly<Record<string, unknown>>,
): JsonValue {
  if (!isRecord(expression)) {
    return typeof expression === 'string' ||
      typeof expression === 'number' ||
      typeof expression === 'boolean'
      ? expression
      : null;
  }
  const path: unknown = isRecord(expression) ? expression['bind'] : undefined;
  if (typeof path !== 'string') return null;
  const [root = '', ...segments] = path.split('.');
  let current: unknown = Object.hasOwn(sources, root) ? sources[root] : undefined;
  for (const segment of segments) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) {
      return null;
    }
    current = current[segment];
  }
  try {
    return current === undefined ? null : toJsonData(current);
  } catch {
    return null;
  }
}

// --- Checks -------------------------------------------------------------------------------------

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
      // Queries exist on pages only (the runtime refuses them in slot trees).
      if (!scope.page) throw new PanelDrop('queries_not_allowed_in_slot');
      entries.push({ kind: 'query', key, query: request.query });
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
  const access = new Map<string, PageAccess>();
  if (used.size === 0) return { entries, access, records: undefined, store: undefined };

  // The runtime carries exactly the granted collections a panel uses; re-checked here.
  const granted = Object.keys(panel.collections ?? {});
  for (const collection of used.keys()) {
    if (!granted.includes(collection)) {
      throw new PanelDrop('collection_not_granted', { collection });
    }
  }
  // Deny by default: the host must say how records here are authorized.
  const records = scope.page ? undefined : slot.records;
  if (scope.page) {
    for (const [collection, operations] of used) {
      const declared = panel.collections?.[collection]?.access;
      if (!declared) throw new PanelDrop('collection_without_access', { collection });
      const accessClass = scope.page.accessClasses.get(declared.class);
      if (!accessClass) {
        throw new PanelDrop('access_class_unknown', { collection, detail: declared.class });
      }
      for (const operation of operations) {
        if (!accessClass.operations.has(operation)) {
          throw new PanelDrop('operation_not_allowed', { collection, detail: operation });
        }
      }
      access.set(collection, { accessClass, anchor: declared.anchor });
    }
  } else {
    if (!records) throw new PanelDrop('records_not_allowed_in_slot');
    for (const collection of used.keys()) {
      // The host's own allowlist, whatever the runtime says (WP-P2R finding 6).
      if (records.collections && !records.collections.has(`${panel.feature}\n${collection}`)) {
        throw new PanelDrop('collection_not_allowed_in_slot', { collection });
      }
    }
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
  return { entries, access, records, store };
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
  const surface = scope.page?.name;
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
  if (allowed !== true)
    throw new PanelDrop('record_unauthorized', { collection, detail: operation });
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

// --- Running ------------------------------------------------------------------------------------

async function callResource(
  scope: PanelScope,
  feature: string,
  name: string,
  input: Readonly<Record<string, unknown>>,
): Promise<JsonObject> {
  const resource = scope.deps.resources.get(name);
  if (!resource) throw new PanelDrop('unknown_resource', { resource: name });
  const problems = resource.input.check(input);
  if (problems) {
    throw new PanelDrop('invalid_resource_input', { resource: name, detail: problems.join('; ') });
  }

  const value = await withTimeout(
    scope.resourceTimeoutMs,
    async (signal) => {
      const args = {
        tenantId: scope.context.tenantId,
        actor: scope.context.actor,
        context: scope.context,
        host: scope.host,
        input,
        feature,
        slot: scope.slot.name,
        traceId: scope.traceId,
        signal,
      };
      let allowed: unknown;
      try {
        allowed = await resource.authorize(args);
      } catch (error) {
        throw new PanelDrop('authorize_failed', {
          resource: name,
          detail: error instanceof Error ? error.name : typeof error,
        });
      }
      // Exactly `true`, or a grant made by `authorized(value)`; nothing else allows.
      if (allowed !== true && !Authorized.is(allowed)) {
        throw new PanelDrop('unauthorized', { resource: name });
      }
      const granted = allowed === true ? undefined : allowed.value;
      try {
        return await resource.resolve({ ...args, authorized: granted });
      } catch (error) {
        throw new PanelDrop('resolve_failed', {
          resource: name,
          detail: error instanceof Error ? error.name : typeof error,
        });
      }
    },
    () => new PanelDrop('resource_timeout', { resource: name }),
  );

  // `resolve` found nothing (e.g. the record disappeared after `authorize`): no panel.
  if (value === null || value === undefined) throw new PanelDrop('not_found', { resource: name });
  let output: JsonValue;
  try {
    output = toJsonData(value);
  } catch (error) {
    const detail = error instanceof NotJsonError ? error.message : 'not JSON';
    throw new PanelDrop('invalid_resource_output', { resource: name, detail });
  }
  // slot-response carries one JSON object per resource data key.
  if (!isJsonObject(output)) {
    throw new PanelDrop('invalid_resource_output', { resource: name, detail: 'not an object' });
  }
  const outputProblems = resource.output.check(output);
  if (outputProblems) {
    throw new PanelDrop('invalid_resource_output', {
      resource: name,
      detail: outputProblems.join('; '),
    });
  }
  return output;
}

/**
 * Reads one record through the feature store, within the per-call deadline. Storage errors drop
 * the panel: an incompatible or invalid collection (`invalid_collection`), anything else
 * (`record_read_failed`, with the storage code), never a partial panel.
 */
async function readRecord(
  scope: PanelScope,
  checked: CheckedPanel,
  feature: string,
  record: ResolvedRecord,
): Promise<FeatureRecord | null> {
  const { collection, id } = record;
  const { store, records } = checked;
  if (!store) throw new PanelDrop('storage_not_configured');
  if (scope.page) {
    const access = pageAccess(checked, collection);
    // Roles first, so nothing is read for an actor the class refuses outright; the anchor the
    // host decides on is the stored one, never one from the browser or the runtime.
    const roles = access.accessClass.roles.get('read');
    if (roles && !roles.some((role) => scope.context.actor.roles.includes(role))) {
      throw new PanelDrop('record_unauthorized', { collection, detail: 'read role' });
    }
    const found = await storeCall(scope, collection, async () =>
      store.collection(collection).get(id),
    );
    // A page about a record that does not exist is not found, like a page that does not exist.
    if (!found) throw new PanelDrop('not_found', { collection });
    await authorizeAccess(
      scope,
      feature,
      collection,
      access,
      'read',
      anchorOf(found, access.anchor),
      id,
    );
    return protocolRecord(found);
  }
  if (!records) throw new PanelDrop('records_not_allowed_in_slot');
  // The host decides before the store is touched: nothing is read for a refused actor.
  await authorizeRecord(scope, records, feature, record, 'read');
  const found = await storeCall(scope, collection, async () =>
    store.collection(collection).get(id),
  );
  return found ? protocolRecord(found) : null;
}

/** Most records one query scans before it is cut off (`truncated`). */
export const QUERY_SCAN_LIMIT = 200;

/** A query's answer: records in (createdAt, id) order, at most its limit. */
export interface QueryResult {
  readonly items: FeatureRecord[];
  readonly truncated: boolean;
}

function byCreation(a: StoredRecord, b: StoredRecord): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Runs a page query: the class's `list` authorization (anchored when the query filters on the
 * anchor field), then at most {@link QUERY_SCAN_LIMIT} matching records through the store's
 * index on the first `where` field (the others checked on each record), ordered by (createdAt,
 * id), each kept only if the class allows `read` with its stored anchor (one decision per
 * anchor per query), cut to the query's limit. `truncated` says more records may match.
 */
async function runQuery(
  scope: PanelScope,
  checked: CheckedPanel,
  feature: string,
  query: ResolvedQuery,
): Promise<QueryResult> {
  const { collection, where, limit } = query;
  const { store } = checked;
  if (!store) throw new PanelDrop('storage_not_configured');
  const access = pageAccess(checked, collection);
  const anchored = where[access.anchor];
  await authorizeAccess(
    scope,
    feature,
    collection,
    access,
    'list',
    typeof anchored === 'string' ? anchored : null,
  );
  const fields = Object.keys(where).toSorted();
  const [first] = fields;
  const records = store.collection(collection);
  const matches = (record: StoredRecord): boolean =>
    fields.every((field) => record.body[field] === where[field]);
  const scanned: StoredRecord[] = [];
  let cursor: string | undefined;
  do {
    const after = cursor;
    // oxlint-disable-next-line no-await-in-loop -- pages are sequential by nature (cursor)
    const page = await storeCall(scope, collection, async () => {
      const options = { limit: MAX_STORE_PAGE, ...(after === undefined ? {} : { cursor: after }) };
      if (first === undefined) return records.list(options);
      const value = where[first];
      if (value === undefined) return records.list(options);
      return records.findBy(first, value, options);
    });
    scanned.push(...page.records.filter(matches));
    cursor = page.cursor;
  } while (cursor !== undefined && scanned.length < QUERY_SCAN_LIMIT);
  let truncated = cursor !== undefined;

  const decisions = new Map<string, boolean>();
  const items: FeatureRecord[] = [];
  for (const record of scanned.toSorted(byCreation)) {
    const anchor = anchorOf(record, access.anchor);
    if (anchor === null) continue;
    let allowed = decisions.get(anchor);
    if (allowed === undefined) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- one decision per anchor, stops at the limit
        await authorizeAccess(scope, feature, collection, access, 'read', anchor, record.id);
        allowed = true;
      } catch (error) {
        // A refusal hides the record; a failing or slow host drops the page (fail closed).
        if (!(error instanceof PanelDrop) || error.reason !== 'record_unauthorized') throw error;
        allowed = false;
      }
      decisions.set(anchor, allowed);
    }
    if (!allowed) continue;
    if (items.length === limit) {
      truncated = true;
      break;
    }
    items.push(protocolRecord(record));
  }
  return { items, truncated };
}

/** Largest page the store returns. */
const MAX_STORE_PAGE = 50;

/**
 * One feature store call within the per-call deadline. Storage errors drop the panel: an
 * incompatible or invalid collection (`invalid_collection`), anything else
 * (`record_read_failed`, with the storage code).
 */
async function storeCall<T>(
  scope: PanelScope,
  collection: string,
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await withTimeout(
      scope.resourceTimeoutMs,
      call,
      () => new PanelDrop('record_timeout', { collection }),
    );
  } catch (error) {
    if (error instanceof PanelDrop) throw error;
    if (
      error instanceof StorageError &&
      (error.code === 'incompatible_schema' || error.code === 'invalid_declaration')
    ) {
      throw new PanelDrop('invalid_collection', { collection, detail: error.code });
    }
    const detail = error instanceof StorageError ? error.code : describeError(error);
    throw new PanelDrop('record_read_failed', { collection, detail });
  }
}

/** Host calls and record reads one request may still make. */
export interface CallBudget {
  remaining: number;
}

/** A panel whose references passed every check and fit the budget, ready to run. */
export interface PanelPlan {
  readonly panel: ResolvedPanel;
  readonly fields: LogFields;
  readonly diagnosticId: string;
  readonly checked: CheckedPanel;
}

export function logDrop(scope: PanelScope, fields: LogFields, error: unknown): undefined {
  if (error instanceof PanelDrop) {
    scope.deps.logger.warn('eachform.slot.panel_dropped', {
      ...fields,
      reason: error.reason,
      ...error.subject,
    });
  } else {
    scope.deps.logger.error('eachform.slot.panel_dropped', {
      ...fields,
      reason: 'internal_error',
      detail: describeError(error),
    });
  }
  return undefined;
}

export function panelFields(
  scope: PanelScope,
  panel: ResolvedPanel,
  diagnosticId: string,
): LogFields {
  return {
    traceId: scope.traceId,
    diagnosticId,
    slot: scope.slot.name,
    feature: panel.feature,
    panelId: panel.panelId,
  };
}

/**
 * Checks a panel ({@link checkPanel}) and reserves its calls from the request budget (panels in
 * resolution order; a panel that does not fit is dropped whole). Synchronous, so the budget is
 * spent in a deterministic order.
 */
export function planPanel(
  scope: PanelScope,
  panel: ResolvedPanel,
  budget: CallBudget,
): PanelPlan | undefined {
  const diagnosticId = newDiagnosticId();
  const fields = panelFields(scope, panel, diagnosticId);
  try {
    const checked = checkPanel(scope, panel);
    // A form saves only a record one of the panel's record sources reads (protocol), so the
    // record reads and queries (each bounded) are all the storage calls.
    const calls = checked.entries.length;
    if (calls > budget.remaining) {
      throw new PanelDrop('resource_budget_exceeded', {
        detail: `${calls} calls, ${budget.remaining} left in this request`,
      });
    }
    budget.remaining -= calls;
    return { panel, fields, diagnosticId, checked };
  } catch (error) {
    return logDrop(scope, fields, error);
  }
}

/**
 * Runs a planned panel's resource calls and record reads through the request's limiter. Any
 * failing call drops the whole panel (the browser never receives partial data), and its calls
 * that have not started yet are skipped.
 */
export async function runPanel(
  scope: PanelScope,
  limiter: Limiter,
  plan: PanelPlan,
): Promise<SlotPanel | undefined> {
  const { panel, fields, diagnosticId, checked } = plan;
  let dropped = false;
  const limited = <T>(work: () => Promise<T>): Promise<T> =>
    limiter.run(async () => {
      // Promise.all already rejected with the first failure; this is never logged.
      if (dropped) throw new PanelDrop('resolve_failed', { detail: 'panel dropped' });
      try {
        return await work();
      } catch (error) {
        // Set before the limiter hands this slot to the next queued call.
        dropped = true;
        throw error;
      }
    });

  try {
    const values = await Promise.all(
      checked.entries.map(async (entry) => {
        if (entry.kind === 'resource') {
          const output = await limited(() =>
            callResource(scope, panel.feature, entry.call.resource, entry.call.input),
          );
          return [entry.key, output] as const;
        }
        if (entry.kind === 'query') {
          const result = await limited(() => runQuery(scope, checked, panel.feature, entry.query));
          return [entry.key, result] as const;
        }
        const record = await limited(() => readRecord(scope, checked, panel.feature, entry.record));
        return [entry.key, record] as const;
      }),
    );
    scope.deps.logger.info('eachform.slot.panel_served', fields);
    return {
      feature: panel.feature,
      panelId: panel.panelId,
      diagnosticId,
      tree: panel.tree,
      data: Object.fromEntries(values),
    };
  } catch (error) {
    return logDrop(scope, fields, error);
  }
}

/** Plans and runs panels with the route's bounded fan-out. */
export async function resolvePanels(
  scope: PanelScope,
  panels: readonly ResolvedPanel[],
): Promise<SlotPanel[]> {
  const { options } = scope.deps;
  // At most `maxResourceCallsPerRequest` host calls and record reads per browser request (whole
  // panels, in resolution order), at most `maxConcurrentResourceCalls` at once.
  const budget: CallBudget = {
    remaining: options.maxResourceCallsPerRequest ?? DEFAULT_MAX_RESOURCE_CALLS,
  };
  const plans = panels.map((panel) => planPanel(scope, panel, budget));
  const limiter = new Limiter(
    options.maxConcurrentResourceCalls ?? DEFAULT_MAX_CONCURRENT_RESOURCE_CALLS,
  );
  const resolved = await Promise.all(
    plans.map(async (plan) => (plan ? runPanel(scope, limiter, plan) : undefined)),
  );
  return resolved.filter((panel): panel is SlotPanel => panel !== undefined);
}
