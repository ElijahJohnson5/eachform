// Record reads and queries of a panel, through the feature store.

import type { FeatureRecord, ResolvedQuery, ResolvedRecord } from '@eachform/protocol';

import { withTimeout } from './async.ts';
import { describeError } from './logger.ts';
import { anchorOf, authorizeAccess, authorizeRecord, pageAccess } from './panel-checks.ts';
import type { CheckedPanel, PageAccess } from './panel-checks.ts';
import { PanelDrop } from './panel-scope.ts';
import type { PanelScope } from './panel-scope.ts';
import { recordComparator } from './query-order.ts';
import type { RecordOrder } from './query-order.ts';
import { StorageError } from './storage/errors.ts';
import { protocolRecord } from './storage/record.ts';
import type { FeatureRecord as StoredRecord } from './storage/record.ts';

/**
 * Reads one record through the feature store, within the per-call deadline. Storage errors drop
 * the panel: an incompatible or invalid collection (`invalid_collection`), anything else
 * (`record_read_failed`, with the storage code), never a partial panel.
 */
export async function readRecord(
  scope: PanelScope,
  checked: CheckedPanel,
  feature: string,
  record: ResolvedRecord,
): Promise<FeatureRecord | null> {
  const { collection, id } = record;
  const { store, records } = checked;
  if (!store) throw new PanelDrop('storage_not_configured');
  // Through an access class: every page collection, and a slot collection that names one.
  if (checked.access.has(collection)) {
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
    // A page about a record that does not exist is not found, like a page that does not exist;
    // a slot panel shows it as missing, as with the slot's own record rule.
    if (!found) {
      if (scope.page) throw new PanelDrop('not_found', { collection });
      return null;
    }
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
 * The start of every page query, list or aggregate: the class's `list` authorization (anchored
 * when the query filters on the anchor field), then a scan of at most `cap` records matching the
 * query's `where` through the store's index on its first field (the others checked on each
 * record). `truncated` says more records may match. Shared so an aggregate (ADR-0036) can never
 * count under a different filter than the list shows.
 */
export async function scanQuery(
  scope: PanelScope,
  checked: CheckedPanel,
  feature: string,
  query: ResolvedQuery,
  cap: number,
): Promise<{
  readonly access: PageAccess;
  readonly scanned: StoredRecord[];
  readonly truncated: boolean;
}> {
  const { collection, where } = query;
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
  } while (cursor !== undefined && scanned.length < cap);
  return { access, scanned: scanned.toSorted(byCreation), truncated: cursor !== undefined };
}

/** See {@link readFilter}. */
export interface ReadFilter {
  /** Whether the viewer may read the record (asks the host once per anchor). */
  readonly allows: (record: StoredRecord) => Promise<boolean>;
  /** Whether `allows` would answer without asking the host. */
  readonly decided: (record: StoredRecord) => boolean;
  /** How many anchors the host decided so far. */
  readonly anchors: () => number;
}

/**
 * The read filter of a page query: whether the class allows `read` of a record with its stored
 * anchor (one host decision per anchor per query; a record without an anchor is never shown).
 * A refusal hides the record; a failing or slow host drops the page (fail closed).
 */
export function readFilter(
  scope: PanelScope,
  feature: string,
  collection: string,
  access: PageAccess,
): ReadFilter {
  const decisions = new Map<string, boolean>();
  return {
    anchors: () => decisions.size,
    decided: (record) => {
      const anchor = anchorOf(record, access.anchor);
      return anchor === null || decisions.has(anchor);
    },
    allows: async (record) => {
      const anchor = anchorOf(record, access.anchor);
      if (anchor === null) return false;
      let allowed = decisions.get(anchor);
      if (allowed === undefined) {
        try {
          await authorizeAccess(scope, feature, collection, access, 'read', anchor, record.id);
          allowed = true;
        } catch (error) {
          if (!(error instanceof PanelDrop) || error.reason !== 'record_unauthorized') throw error;
          allowed = false;
        }
        decisions.set(anchor, allowed);
      }
      return allowed;
    },
  };
}

/**
 * Runs a page query: {@link scanQuery} (at most {@link QUERY_SCAN_LIMIT} matching records,
 * ordered by the tree's `orderBy` (ADR-0035; only the scanned records are ordered) or else
 * (createdAt, id)), each kept only if {@link readFilter} allows it, cut to the query's limit.
 * `truncated` says more records may match.
 */
export async function runQuery(
  scope: PanelScope,
  checked: CheckedPanel,
  feature: string,
  query: ResolvedQuery,
  order?: RecordOrder,
): Promise<QueryResult> {
  const {
    access,
    scanned,
    truncated: more,
  } = await scanQuery(scope, checked, feature, query, QUERY_SCAN_LIMIT);
  let truncated = more;
  const filter = readFilter(scope, feature, query.collection, access);
  const items: FeatureRecord[] = [];
  const listed = order === undefined ? scanned : scanned.toSorted(recordComparator(order));
  for (const record of listed) {
    // oxlint-disable-next-line no-await-in-loop -- one decision per anchor, stops at the limit
    if (!(await filter.allows(record))) continue;
    if (items.length === query.limit) {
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
export async function storeCall<T>(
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
