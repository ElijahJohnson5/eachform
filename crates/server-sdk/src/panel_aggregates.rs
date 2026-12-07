//! Aggregate queries of a page panel (ADR-0036; the TS SDK's `panel-aggregates.ts`): the counts
//! and sums a `summary` shows, over exactly the records the same query would list (the same
//! scan, the class's `list` and per-anchor `read`), bounded in records, host decisions and time.

use std::collections::BTreeMap;

use eachform_protocol::Measure;
use serde_json::{Map, Value};

use crate::aggregate::aggregate_records;
use crate::effects::{Either, race};
use crate::panel_checks::CheckedPanel;
use crate::panel_records::{ReadFilter, scan_query};
use crate::panels::{Dropped, Scope, dropped};

/// Most records one aggregate scans (`truncated` past it).
const AGGREGATE_SCAN_LIMIT: usize = 1000;
/// Most anchors the host decides for one aggregate; records under others are skipped
/// (`truncated`).
const AGGREGATE_ANCHOR_LIMIT: usize = 200;
/// The whole aggregate's deadline; past it the panel is dropped (`record_timeout`).
const AGGREGATE_TIMEOUT_MS: u64 = 5000;

/// The measures of `aggregate` over the records of the query the viewer may read.
pub(crate) async fn run_aggregate<H: Sync>(
    scope: &Scope<'_, H>,
    checked: &CheckedPanel<'_, H>,
    feature: &str,
    collection: &str,
    filter: &BTreeMap<String, Value>,
    aggregate: &BTreeMap<String, Measure>,
) -> Result<Value, Dropped> {
    let work = async {
        let (access, scanned, truncated) = scan_query(
            scope,
            checked,
            feature,
            collection,
            filter,
            AGGREGATE_SCAN_LIMIT,
        )
        .await?;
        let mut reads = ReadFilter::new(scope, access, feature, collection);
        let mut kept: Vec<&Map<String, Value>> = Vec::new();
        let mut stopped = false;
        for record in &scanned {
            if !reads.decided(record) && reads.anchors() >= AGGREGATE_ANCHOR_LIMIT {
                stopped = true;
                continue;
            }
            if reads.allows(record).await? {
                kept.push(&record.body);
            }
        }
        Ok(aggregate_records(aggregate, &kept, truncated || stopped))
    };
    let clock = &scope.inner.clock;
    let deadline = clock.deadline_ms().saturating_add(AGGREGATE_TIMEOUT_MS);
    match race(work, clock.sleep_until(deadline)).await {
        Either::Left(result) => result,
        Either::Right(()) => Err(dropped("record_timeout", format!("{collection} aggregate"))),
    }
}
