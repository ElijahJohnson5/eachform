//! Panel checks before any host code runs, and record authorization: a slot's record rule and
//! the access classes of a page, a region or a slot that has some (the TS SDK's
//! `panel-checks.ts`).

use std::collections::BTreeMap;

use eachform_protocol::values::RecordOrder;
use eachform_protocol::{Measure, ResolvedPanel};
use serde_json::{Map, Value};

use crate::authorize::{AccessCall, RecordAccess, RecordCall};
use crate::effects::{Either, race};
use crate::panels::{Dropped, Scope, dropped};
use crate::registry::{RegisteredAccessClass, RegisteredRecords};
use crate::resource::Authorization;
use crate::storage::{FeatureStore, FeatureTarget};

/// One data key of a panel and how it is filled.
pub(crate) enum Entry {
    Resource {
        key: String,
        resource: String,
        input: Value,
    },
    Record {
        key: String,
        collection: String,
        id: String,
    },
    Query {
        key: String,
        collection: String,
        filter: BTreeMap<String, Value>,
        limit: u32,
        order: Option<RecordOrder>,
        /// An aggregate query's measures, from the panel's tree (literal: the runtime never
        /// substitutes them).
        aggregate: Option<BTreeMap<String, Measure>>,
    },
}

/// How a page reaches one collection: the access class and the anchor field.
pub(crate) struct PageAccess<'a, H> {
    pub(crate) class: &'a RegisteredAccessClass<H>,
    pub(crate) anchor: String,
}

/// A panel whose references passed every check.
pub(crate) struct CheckedPanel<'a, H> {
    pub(crate) entries: Vec<Entry>,
    /// Collections reached through an access class.
    pub(crate) access: BTreeMap<String, PageAccess<'a, H>>,
    /// The slot's record rule, when a collection uses it.
    pub(crate) records: Option<&'a RegisteredRecords<H>>,
    /// The feature's store for the trusted tenant and actor, when the panel uses records.
    pub(crate) store: Option<FeatureStore<'a>>,
}

impl<H> CheckedPanel<'_, H> {
    pub(crate) fn page_access(&self, collection: &str) -> Result<&PageAccess<'_, H>, Dropped> {
        self.access
            .get(collection)
            .ok_or_else(|| dropped("collection_without_access", collection))
    }
}

/// The tree's `orderBy` for a query key, with the field's choices when it is a string enum.
fn query_order(panel: &ResolvedPanel, value: &Value, key: &str) -> Option<RecordOrder> {
    let source = panel.tree.queries.get(key)?;
    let order = source.order_by.as_ref()?;
    let property = &value["collections"][&source.collection]["record"]["properties"][&order.field];
    let choices = (property["type"].as_str() == Some("string"))
        .then(|| property["enum"].as_array())
        .flatten()
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        });
    Some(RecordOrder {
        field: order.field.clone(),
        descending: matches!(
            order.direction,
            Some(eachform_protocol::SortDirection::Desc)
        ),
        choices,
    })
}

/// Whether a tree has a board with moves (ADR-0038), anywhere.
fn has_board_moves(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().any(has_board_moves),
        Value::Object(members) => {
            (members.get("type").and_then(Value::as_str) == Some("board")
                && members.contains_key("moves"))
                || members.values().any(has_board_moves)
        }
        _ => false,
    }
}

fn entries<H>(
    scope: &Scope<'_, H>,
    panel: &ResolvedPanel,
    value: &Value,
) -> Result<Vec<Entry>, Dropped> {
    let registry = &scope.inner.registry;
    let mut out = Vec::new();
    for key in value["data"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(k, _)| k)
    {
        if let Some(record) = panel.records.get(key) {
            out.push(Entry::Record {
                key: key.clone(),
                collection: record.collection.clone(),
                id: record.id.clone(),
            });
        } else if let Some(query) = panel.queries.get(key) {
            if scope.access_surface().is_none() {
                return Err(dropped("queries_not_allowed_in_slot", key.clone()));
            }
            out.push(Entry::Query {
                key: key.clone(),
                collection: query.collection.clone(),
                filter: query.filter.clone(),
                limit: query.limit,
                order: query_order(panel, value, key),
                aggregate: panel
                    .tree
                    .queries
                    .get(key)
                    .and_then(|q| q.aggregate.clone()),
            });
        } else if let Some(call) = panel.data.get(key) {
            if !scope.slot.resources.contains(&call.resource) {
                return Err(dropped(
                    "resource_not_allowed_in_slot",
                    call.resource.clone(),
                ));
            }
            if registry.resource(&call.resource).is_none() {
                return Err(dropped("unknown_resource", call.resource.clone()));
            }
            out.push(Entry::Resource {
                key: key.clone(),
                resource: call.resource.clone(),
                input: Value::Object(call.input.clone()),
            });
        }
    }
    Ok(out)
}

/// Every collection the panel uses, with its operations.
fn used_collections<H>(
    scope: &Scope<'_, H>,
    panel: &ResolvedPanel,
    value: &Value,
    entries: &[Entry],
) -> Result<BTreeMap<String, Vec<&'static str>>, Dropped> {
    let mut used: BTreeMap<String, Vec<&'static str>> = BTreeMap::new();
    let mut add = |collection: &str, operation: &'static str| {
        let operations = used.entry(collection.to_owned()).or_default();
        if !operations.contains(&operation) {
            operations.push(operation);
        }
    };
    for entry in entries {
        match entry {
            Entry::Record { collection, .. } => add(collection, "read"),
            Entry::Query { collection, .. } => add(collection, "list"),
            Entry::Resource { .. } => {}
        }
    }
    for (id, form) in &panel.forms {
        if let Some(save) = &form.save_record {
            add(&save.collection, "update");
        }
        for step in value["forms"][id]["steps"].as_array().into_iter().flatten() {
            if let Some(collection) = step["transition"]["collection"].as_str() {
                add(collection, "transition");
            }
        }
        if let Some(create) = &form.create_record {
            if scope.page.is_none() {
                return Err(dropped("creates_not_allowed_in_slot", id.clone()));
            }
            add(&create.collection, "create");
        }
    }
    if has_board_moves(&value["tree"]["root"]) {
        // Board moves (ADR-0038) are not in the Rust SDK yet: fail closed.
        return Err(dropped("boards_unsupported", ""));
    }
    Ok(used)
}

/// Every host-side check on a panel's references, before any host code or storage call.
pub(crate) fn check_panel<'a, H>(
    scope: &'a Scope<'a, H>,
    panel: &ResolvedPanel,
    value: &'a Value,
) -> Result<CheckedPanel<'a, H>, Dropped> {
    let registry = &scope.inner.registry;
    for (name, resolved) in &panel.actions {
        if !scope.slot.actions.iter().any(|a| a == name) {
            return Err(dropped("action_not_allowed_in_slot", name.clone()));
        }
        let Some(action) = registry.action(name) else {
            return Err(dropped("unknown_action", name.clone()));
        };
        if resolved.version != action.version {
            return Err(dropped("action_version_mismatch", name.clone()));
        }
    }
    let entries = entries(scope, panel, value)?;
    let used = used_collections(scope, panel, value, &entries)?;
    let mut access = BTreeMap::new();
    if used.is_empty() {
        return Ok(CheckedPanel {
            entries,
            access,
            records: None,
            store: None,
        });
    }
    for collection in used.keys() {
        if !panel.collections.contains_key(collection) {
            return Err(dropped("collection_not_granted", collection.clone()));
        }
    }
    // Deny by default: on a page every collection goes through an access class; in a slot, a
    // collection that names one of the slot's classes does, and any other keeps the slot's
    // record rule.
    let surface = scope.access_surface();
    let records = if scope.page.is_some() {
        None
    } else {
        scope.slot.records
    };
    let mut legacy = false;
    for (collection, operations) in &used {
        let declared = panel
            .collections
            .get(collection)
            .and_then(|c| c.access.as_ref());
        if let Some((_, classes)) = surface
            && (scope.page.is_some() || declared.is_some())
        {
            let Some(declared) = declared else {
                return Err(dropped("collection_without_access", collection.clone()));
            };
            let Some(class) = classes.iter().find(|c| c.name == declared.class_name) else {
                return Err(dropped("access_class_unknown", collection.clone()));
            };
            if let Some(operation) = operations
                .iter()
                .find(|op| !class.operations.iter().any(|o| o == *op))
            {
                return Err(dropped(
                    "operation_not_allowed",
                    format!("{collection} {operation}"),
                ));
            }
            access.insert(
                collection.clone(),
                PageAccess {
                    class,
                    anchor: declared.anchor.clone(),
                },
            );
            continue;
        }
        if operations.contains(&"list") {
            return Err(dropped("queries_not_allowed_in_slot", collection.clone()));
        }
        let Some(rule) = records else {
            return Err(dropped("records_not_allowed_in_slot", collection.clone()));
        };
        if let Some(pairs) = &rule.collections
            && !pairs
                .iter()
                .any(|(f, c)| *f == panel.feature && c == collection)
        {
            return Err(dropped(
                "collection_not_allowed_in_slot",
                collection.clone(),
            ));
        }
        legacy = true;
    }
    let Some(service) = &scope.inner.storage else {
        return Err(dropped("storage_not_configured", ""));
    };
    let empty = empty_map();
    let collections = value["collections"].as_object().unwrap_or(empty);
    let store = service
        .feature_store(
            &scope.context.tenant_id,
            &scope.context.actor.id,
            FeatureTarget {
                feature: value["feature"].as_str().unwrap_or_default(),
                collections,
                granted: None,
            },
        )
        .map_err(|error| dropped("invalid_collection", error.code.as_str()))?;
    Ok(CheckedPanel {
        entries,
        access,
        records: if legacy { records } else { None },
        store: Some(store),
    })
}

fn empty_map() -> &'static Map<String, Value> {
    static EMPTY: std::sync::OnceLock<Map<String, Value>> = std::sync::OnceLock::new();
    EMPTY.get_or_init(Map::new)
}

fn has_role(scope: &Scope<'_, impl Sized>, roles: &[String]) -> bool {
    roles
        .iter()
        .any(|role| scope.context.actor.roles.contains(role))
}

/// Whether the class's roles for `operation` (when it names any) include one of the actor's.
pub(crate) fn roles_allow<H>(
    scope: &Scope<'_, H>,
    class: &RegisteredAccessClass<H>,
    operation: &str,
) -> bool {
    class
        .roles
        .iter()
        .find(|(op, _)| op == operation)
        .is_none_or(|(_, roles)| has_role(scope, roles))
}

/// The host's answer within the per-call deadline: `record_authorize_failed` for an error,
/// `record_authorize_timeout` when late, `record_unauthorized` unless it allows.
async fn decided<H>(
    scope: &Scope<'_, H>,
    collection: &str,
    detail: &str,
    work: impl Future<Output = Result<Authorization, crate::error::HostError>>,
) -> Result<(), Dropped> {
    let clock = &scope.inner.clock;
    let deadline = clock.deadline_ms() + scope.resource_timeout_ms;
    match race(clock.sleep_until(deadline), work).await {
        Either::Left(()) => Err(dropped("record_authorize_timeout", collection)),
        Either::Right(Err(_)) => Err(dropped("record_authorize_failed", collection)),
        Either::Right(Ok(Authorization::Deny)) => Err(dropped(
            "record_unauthorized",
            format!("{collection} {detail}"),
        )),
        Either::Right(Ok(Authorization::Allow)) => Ok(()),
    }
}

/// Asks an access class whether this actor may perform `operation` on records of `collection`
/// anchored to `anchor`: the class's roles first, then its rule within the deadline.
pub(crate) async fn authorize_access<H: Sync>(
    scope: &Scope<'_, H>,
    feature: &str,
    collection: &str,
    access: &PageAccess<'_, H>,
    operation: &str,
    anchor: Option<&str>,
    record_id: Option<&str>,
) -> Result<(), Dropped> {
    let class = access.class;
    let Some((surface, _)) = scope.access_surface() else {
        return Err(dropped("record_unauthorized", collection));
    };
    if !class.operations.iter().any(|o| o == operation) {
        return Err(dropped("record_unauthorized", collection));
    }
    if !roles_allow(scope, class, operation) {
        return Err(dropped(
            "record_unauthorized",
            format!("{collection} {operation} role"),
        ));
    }
    let Some(rule) = &class.authorize else {
        return Err(dropped("record_unauthorized", collection));
    };
    let call = AccessCall {
        context: scope.context,
        host: scope.host,
        surface,
        feature,
        collection,
        operation,
        anchor,
        record_id,
        trace_id: scope.trace_id,
    };
    decided(scope, collection, operation, rule.authorize(&call)).await
}

/// Asks the slot's record rule whether this actor may `access` the record.
pub(crate) async fn authorize_record<H: Sync>(
    scope: &Scope<'_, H>,
    records: &RegisteredRecords<H>,
    feature: &str,
    collection: &str,
    id: &str,
    access: RecordAccess,
) -> Result<(), Dropped> {
    let Some(rule) = &records.authorize else {
        return Err(dropped("record_unauthorized", collection));
    };
    let call = RecordCall {
        context: scope.context,
        host: scope.host,
        feature,
        collection,
        id,
        access,
        slot: scope.slot.name,
        trace_id: scope.trace_id,
    };
    decided(scope, collection, access.as_str(), rule.authorize(&call)).await
}

/// The anchor a stored record body holds, when it is a string.
pub(crate) fn anchor_of<'r>(body: &'r Map<String, Value>, field: &str) -> Option<&'r str> {
    body.get(field).and_then(Value::as_str)
}
