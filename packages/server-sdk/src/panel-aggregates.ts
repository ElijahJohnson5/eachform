// Aggregate queries of a page panel (ADR-0036): the counts and sums a `summary` shows, over
// exactly the records the same query would list.

import { aggregateRecords } from '@eachform/protocol';
import type { Aggregate, AggregateResult, ResolvedQuery } from '@eachform/protocol';

import { withTimeout } from './async.ts';
import type { CheckedPanel } from './panel-checks.ts';
import { readFilter, scanQuery } from './panel-records.ts';
import { PanelDrop } from './panel-scope.ts';
import type { PanelScope } from './panel-scope.ts';

/** Most matching records one aggregate scans; past it every number is a lower bound. */
export const AGGREGATE_SCAN_LIMIT = 1000;
/** Most anchors one aggregate asks the host about; records of further anchors are not counted. */
export const AGGREGATE_ANCHOR_LIMIT = 200;
/** Longest one aggregate may take (its store and host calls also have their own deadlines). */
export const AGGREGATE_TIMEOUT_MS = 5000;

/**
 * Runs an aggregate query: the list's start ({@link scanQuery}: the class's `list` authorization,
 * at most {@link AGGREGATE_SCAN_LIMIT} records matching `where`), the list's read filter
 * ({@link readFilter}: `read` per stored anchor, at most {@link AGGREGATE_ANCHOR_LIMIT} anchors),
 * then the measures over the records it keeps. A record the viewer may not read never changes a
 * number. `truncated` when the scan or the anchor budget stopped early. A failing or slow host or
 * store, or the whole aggregate past {@link AGGREGATE_TIMEOUT_MS}, drops the page (fail closed).
 */
export async function runAggregate(
  scope: PanelScope,
  checked: CheckedPanel,
  feature: string,
  query: ResolvedQuery,
  aggregate: Aggregate,
): Promise<AggregateResult> {
  return withTimeout(
    AGGREGATE_TIMEOUT_MS,
    async () => {
      const { access, scanned, truncated } = await scanQuery(
        scope,
        checked,
        feature,
        query,
        AGGREGATE_SCAN_LIMIT,
      );
      const filter = readFilter(scope, feature, query.collection, access);
      const kept = [];
      let stopped = false;
      for (const record of scanned) {
        if (!filter.decided(record) && filter.anchors() >= AGGREGATE_ANCHOR_LIMIT) {
          stopped = true;
          continue;
        }
        // oxlint-disable-next-line no-await-in-loop -- one host decision per anchor, bounded
        if (await filter.allows(record)) kept.push(record.body);
      }
      return aggregateRecords(aggregate, kept, truncated || stopped);
    },
    () => new PanelDrop('record_timeout', { collection: query.collection, detail: 'aggregate' }),
  );
}
