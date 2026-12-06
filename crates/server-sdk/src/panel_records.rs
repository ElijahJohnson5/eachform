//! Record reads and queries of a panel, through the feature store (the TS SDK's
//! `panel-records.ts`).

use std::collections::BTreeMap;

use eachform_protocol::values::{OrderableRecord, RecordOrder, sort_records};
use serde_json::{Map, Value, json};

use crate::authorize::RecordAccess;
use crate::effects::{Either, race};
use crate::panel_checks::{
    CheckedPanel, PageAccess, anchor_of, authorize_access, authorize_record, roles_allow,
};
use crate::panels::{Dropped, Scope, dropped};
use crate::storage::{FeatureRecord, RecordPage, StorageError, StorageErrorCode};

/// Most records one query scans before it is cut off (`truncated`).
const QUERY_SCAN_LIMIT: usize = 200;
/// Largest page the store returns.
const MAX_STORE_PAGE: usize = 50;

impl OrderableRecord for FeatureRecord {
    fn id(&self) -> &str {
        &self.id
    }

    fn created_at(&self) -> &str {
        &self.created_at
    }

    fn body(&self) -> &Map<String, Value> {
        &self.body
    }
}

fn storage_drop(collection: &str, error: &StorageError) -> Dropped {
    match error.code {
        StorageErrorCode::IncompatibleSchema | StorageErrorCode::InvalidDeclaration => dropped(
            "invalid_collection",
            format!("{collection} {}", error.code.as_str()),
        ),
        code => dropped(
            "record_read_failed",
            format!("{collection} {}", code.as_str()),
        ),
    }
}

/// One feature store call within the per-call deadline; storage errors drop the panel.
pub(crate) async fn store_call<H, T>(
    scope: &Scope<'_, H>,
    collection: &str,
    call: impl Future<Output = Result<T, StorageError>>,
) -> Result<T, Dropped> {
    let clock = &scope.inner.clock;
    let deadline = clock.deadline_ms() + scope.resource_timeout_ms;
    match race(clock.sleep_until(deadline), call).await {
        Either::Left(()) => Err(dropped("record_timeout", collection)),
        Either::Right(result) => result.map_err(|error| storage_drop(collection, &error)),
    }
}

/// Reads one record: through an access class (roles first, then the store, then the class's
/// rule with the stored anchor), or through the slot's record rule (before the store).
pub(crate) async fn read_record<H: Sync>(
    scope: &Scope<'_, H>,
    checked: &CheckedPanel<'_, H>,
    feature: &str,
    collection: &str,
    id: &str,
) -> Result<Value, Dropped> {
    let Some(store) = &checked.store else {
        return Err(dropped("storage_not_configured", collection));
    };
    if let Some(access) = checked.access.get(collection) {
        if !roles_allow(scope, access.class, "read") {
            return Err(dropped(
                "record_unauthorized",
                format!("{collection} read role"),
            ));
        }
        let records = store
            .collection(collection)
            .map_err(|e| storage_drop(collection, &e))?;
        let found = store_call(scope, collection, records.get(id)).await?;
        let Some(found) = found else {
            // A page about a record that does not exist is not found, like a missing page.
            if scope.page.is_some() {
                return Err(dropped("not_found", collection));
            }
            return Ok(Value::Null);
        };
        let anchor = anchor_of(&found.body, &access.anchor);
        authorize_access(scope, feature, collection, access, "read", anchor, Some(id)).await?;
        return Ok(found.protocol());
    }
    let Some(rules) = checked.records else {
        return Err(dropped("records_not_allowed_in_slot", collection));
    };
    authorize_record(scope, rules, feature, collection, id, RecordAccess::Read).await?;
    let records = store
        .collection(collection)
        .map_err(|e| storage_drop(collection, &e))?;
    let found = store_call(scope, collection, records.get(id)).await?;
    Ok(found.map_or(Value::Null, |record| record.protocol()))
}

/// The start of a page query: the class's `list` authorization (anchored when the query filters
/// on the anchor field), then at most `cap` records matching `filter` through the store's index
/// on its first field, the others checked on each record, in (createdAt, id) order.
async fn scan_query<'c, H: Sync>(
    scope: &Scope<'_, H>,
    checked: &'c CheckedPanel<'_, H>,
    feature: &str,
    collection: &str,
    filter: &BTreeMap<String, Value>,
) -> Result<(&'c PageAccess<'c, H>, Vec<FeatureRecord>, bool), Dropped> {
    let Some(store) = &checked.store else {
        return Err(dropped("storage_not_configured", collection));
    };
    let access = checked.page_access(collection)?;
    let anchored = filter.get(&access.anchor).and_then(Value::as_str);
    authorize_access(scope, feature, collection, access, "list", anchored, None).await?;
    let records = store
        .collection(collection)
        .map_err(|e| storage_drop(collection, &e))?;
    let first = filter.iter().next();
    let mut scanned = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let after = cursor.as_deref();
        let page: RecordPage = match first {
            None => store_call(scope, collection, records.list(MAX_STORE_PAGE, after)).await?,
            Some((field, value)) => {
                store_call(
                    scope,
                    collection,
                    records.find_by(field, value, MAX_STORE_PAGE, after),
                )
                .await?
            }
        };
        scanned.extend(
            page.records
                .into_iter()
                .filter(|record| filter.iter().all(|(f, v)| record.body.get(f) == Some(v))),
        );
        cursor = page.next;
        if cursor.is_none() || scanned.len() >= QUERY_SCAN_LIMIT {
            break;
        }
    }
    sort_records(&mut scanned, None);
    Ok((access, scanned, cursor.is_some()))
}

/// Runs a page query: the scan, ordered by the tree's `orderBy` when it has one, each record
/// kept only if the class allows `read` with its stored anchor (one decision per anchor; a
/// refusal hides it, any other failure drops the panel), cut to the query's limit.
pub(crate) async fn run_query<H: Sync>(
    scope: &Scope<'_, H>,
    checked: &CheckedPanel<'_, H>,
    feature: &str,
    collection: &str,
    filter: &BTreeMap<String, Value>,
    limit: u32,
    order: Option<&RecordOrder>,
) -> Result<Value, Dropped> {
    let (access, mut scanned, mut truncated) =
        scan_query(scope, checked, feature, collection, filter).await?;
    if order.is_some() {
        sort_records(&mut scanned, order);
    }
    let mut decisions: BTreeMap<String, bool> = BTreeMap::new();
    let mut items = Vec::new();
    for record in &scanned {
        let Some(anchor) = anchor_of(&record.body, &access.anchor) else {
            continue;
        };
        let allowed = match decisions.get(anchor) {
            Some(allowed) => *allowed,
            None => {
                let decision = authorize_access(
                    scope,
                    feature,
                    collection,
                    access,
                    "read",
                    Some(anchor),
                    Some(&record.id),
                )
                .await;
                let allowed = match decision {
                    Ok(()) => true,
                    Err(why) if why.reason == "record_unauthorized" => false,
                    Err(why) => return Err(why),
                };
                decisions.insert(anchor.to_owned(), allowed);
                allowed
            }
        };
        if !allowed {
            continue;
        }
        if items.len() == usize::try_from(limit).unwrap_or(usize::MAX) {
            truncated = true;
            break;
        }
        items.push(record.protocol());
    }
    Ok(json!({ "items": items, "truncated": truncated }))
}
