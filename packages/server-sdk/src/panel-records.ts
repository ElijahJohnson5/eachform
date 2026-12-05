// Record reads and queries of a panel, through the feature store.

import type { FeatureRecord, ResolvedQuery, ResolvedRecord } from '@eachform/protocol';

import { withTimeout } from './async.ts';
import { describeError } from './logger.ts';
import { anchorOf, authorizeAccess, authorizeRecord, pageAccess } from './panel-checks.ts';
import type { CheckedPanel } from './panel-checks.ts';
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

/**
 * Runs a page query: the class's `list` authorization (anchored when the query filters on the
 * anchor field), then at most {@link QUERY_SCAN_LIMIT} matching records through the store's
 * index on the first `where` field (the others checked on each record), ordered by the tree's
 * `orderBy` (ADR-0035; only the scanned records are ordered) or else (createdAt, id), each kept only if the class allows `read` with its stored anchor (one decision per
 * anchor per query), cut to the query's limit. `truncated` says more records may match.
 */
export async function runQuery(
  scope: PanelScope,
  checked: CheckedPanel,
  feature: string,
  query: ResolvedQuery,
  order?: RecordOrder,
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
  for (const record of scanned.toSorted(recordComparator(order))) {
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
