//! Panels of a slot, page or region resolution (the TS SDK's `panels.ts`). Per panel, before any
//! host code runs ([`check_panel`]): every resource is in the surface's allowlist and
//! registered, every action the panel may trigger is allowlisted and registered at the version
//! the runtime resolved, and every collection is granted and reached through an access class or
//! the slot's record rule. Then, bounded (per-request budget, concurrency limit, per-call
//! deadline): resources run `authorize` then `resolve`, and record reads and queries go through
//! the feature store for the trusted tenant and the panel's feature. A panel any of whose calls
//! is refused, fails, finds nothing or returns invalid output is dropped (and logged under its
//! diagnostic id), never the page. An aggregate query (`panel_aggregates.rs`) counts exactly the
//! records the same list query would show; a board with moves tells the browser whether the
//! viewer may move its cards (`boards`, `panel_boards.rs`).

use std::sync::atomic::{AtomicBool, Ordering};

use eachform_protocol::ResolvedPanel;
use eachform_protocol::values::request_day;
use serde_json::{Map, Value, json};
use tokio::sync::Semaphore;

use crate::context::{Resolved, TrustedContext};
use crate::effects::{BoxFuture, Either, join_all, race};
use crate::json::{MAX_JSON_DEPTH, to_json_data};
use crate::panel_aggregates::run_aggregate;
use crate::panel_boards::board_access;
use crate::panel_checks::{CheckedPanel, Entry, check_panel};
use crate::panel_records::{read_record, run_query};
use crate::registry::{
    RegisteredAccessClass, RegisteredPageSurface, RegisteredRecords, RegisteredRegion,
    RegisteredSlot,
};
use crate::resource::{Authorization, ResourceCall};
use crate::server::Inner;

pub(crate) const RESOURCE_TIMEOUT_MS: u64 = 2000;
const MAX_RESOURCE_CALLS: usize = 32;
const MAX_CONCURRENT_RESOURCE_CALLS: usize = 8;

/// What a panel may reach where it renders: a slot, or the slot-like part of a page surface.
pub(crate) struct Surface<'a, H> {
    pub(crate) name: &'a str,
    pub(crate) resources: &'a [String],
    pub(crate) actions: &'a [String],
    pub(crate) records: Option<&'a RegisteredRecords<H>>,
    pub(crate) access_classes: &'a [RegisteredAccessClass<H>],
}

/// The access classes of a page surface or a region: every collection goes through one.
pub(crate) struct PageClasses<'a, H> {
    pub(crate) name: &'a str,
    pub(crate) access_classes: &'a [RegisteredAccessClass<H>],
}

/// One request's view for its panels.
pub(crate) struct Scope<'a, H> {
    pub(crate) inner: &'a Inner<H>,
    pub(crate) slot: Surface<'a, H>,
    /// Set for a page or region panel.
    pub(crate) page: Option<PageClasses<'a, H>>,
    pub(crate) context: &'a TrustedContext,
    pub(crate) host: &'a H,
    pub(crate) trace_id: &'a str,
    pub(crate) resource_timeout_ms: u64,
    /// Records why the first panel was dropped (a Studio preview answers by the reason).
    pub(crate) drops: Option<&'a std::sync::OnceLock<&'static str>>,
}

impl<'a, H> Scope<'a, H> {
    pub(crate) fn slot(
        inner: &'a Inner<H>,
        slot: &'a RegisteredSlot<H>,
        resolved: &'a Resolved<H>,
        trace_id: &'a str,
    ) -> Self {
        Self {
            inner,
            slot: Surface {
                name: &slot.name,
                resources: &slot.resources,
                actions: &slot.actions,
                records: slot.records.as_ref(),
                access_classes: &slot.access_classes,
            },
            page: None,
            context: &resolved.context,
            host: &resolved.host,
            trace_id,
            resource_timeout_ms: RESOURCE_TIMEOUT_MS,
            drops: None,
        }
    }

    pub(crate) fn page(
        inner: &'a Inner<H>,
        surface: &'a RegisteredPageSurface<H>,
        resolved: &'a Resolved<H>,
        trace_id: &'a str,
    ) -> Self {
        Self {
            inner,
            slot: Surface {
                name: &surface.name,
                resources: &surface.resources,
                actions: &surface.actions,
                records: surface.records.as_ref(),
                access_classes: &[],
            },
            page: Some(PageClasses {
                name: &surface.name,
                access_classes: &surface.access_classes,
            }),
            context: &resolved.context,
            host: &resolved.host,
            trace_id,
            resource_timeout_ms: RESOURCE_TIMEOUT_MS,
            drops: None,
        }
    }

    pub(crate) fn region(
        inner: &'a Inner<H>,
        slot: &'a RegisteredSlot<H>,
        region: &'a RegisteredRegion<H>,
        resolved: &'a Resolved<H>,
        trace_id: &'a str,
    ) -> Self {
        let mut scope = Self::slot(inner, slot, resolved, trace_id);
        scope.page = Some(PageClasses {
            name: &slot.name,
            access_classes: &region.access_classes,
        });
        scope.resource_timeout_ms = region.timeout_ms;
        scope
    }

    /// Where access classes come from: the page or region, or a slot that has some.
    pub(crate) fn access_surface(&self) -> Option<(&'a str, &'a [RegisteredAccessClass<H>])> {
        match &self.page {
            Some(page) => Some((page.name, page.access_classes)),
            None if !self.slot.access_classes.is_empty() => {
                Some((self.slot.name, self.slot.access_classes))
            }
            None => None,
        }
    }
}

/// Why a panel is dropped, and what it concerns.
#[derive(Debug)]
pub(crate) struct Dropped {
    pub(crate) reason: &'static str,
    pub(crate) subject: String,
}

pub(crate) fn dropped(reason: &'static str, subject: impl Into<String>) -> Dropped {
    Dropped {
        reason,
        subject: subject.into(),
    }
}

/// Whether a (validated) tree reads `now.today` anywhere.
fn binds_today(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().any(binds_today),
        Value::Object(members) => {
            members.get("bind").and_then(Value::as_str) == Some("now.today")
                || members.values().any(binds_today)
        }
        _ => false,
    }
}

async fn call_resource<H: Sync>(
    scope: &Scope<'_, H>,
    feature: &str,
    name: &str,
    input: &Value,
) -> Result<Value, Dropped> {
    let resource = scope
        .inner
        .registry
        .resource(name)
        .ok_or_else(|| dropped("unknown_resource", name))?;
    let input =
        to_json_data(input, MAX_JSON_DEPTH).map_err(|_| dropped("invalid_resource_input", name))?;
    if resource.input.check(&input).is_some() {
        return Err(dropped("invalid_resource_input", name));
    }
    let args = ResourceCall {
        context: scope.context,
        host: scope.host,
        input: &input,
        feature,
        slot: scope.slot.name,
        trace_id: scope.trace_id,
    };
    let work = async {
        match resource.handler.authorize(&args).await {
            Err(_) => return Err(dropped("authorize_failed", name)),
            Ok(Authorization::Deny) => return Err(dropped("unauthorized", name)),
            Ok(Authorization::Allow) => {}
        }
        resource
            .handler
            .resolve(&args)
            .await
            .map_err(|_| dropped("resolve_failed", name))
    };
    let clock = &scope.inner.clock;
    let deadline = clock.deadline_ms() + scope.resource_timeout_ms;
    let value = match race(clock.sleep_until(deadline), work).await {
        Either::Left(()) => return Err(dropped("resource_timeout", name)),
        Either::Right(result) => result?,
    };
    let Some(value) = value.filter(|v| !v.is_null()) else {
        return Err(dropped("not_found", name));
    };
    let output = to_json_data(&value, MAX_JSON_DEPTH)
        .map_err(|_| dropped("invalid_resource_output", name))?;
    if !output.is_object() || resource.output.check(&output).is_some() {
        return Err(dropped("invalid_resource_output", name));
    }
    Ok(output)
}

pub(crate) fn log_drop<H>(scope: &Scope<'_, H>, panel: &Value, diagnostic_id: &str, why: &Dropped) {
    if let Some(drops) = scope.drops {
        let _first = drops.set(why.reason);
    }
    tracing::warn!(
        trace_id = scope.trace_id,
        diagnostic_id,
        slot = %scope.slot.name,
        feature = panel["feature"].as_str().unwrap_or_default(),
        panel_id = panel["panelId"].as_str().unwrap_or_default(),
        reason = why.reason,
        subject = %why.subject,
        "eachform.slot.panel_dropped"
    );
}

/// A panel whose references passed every check and fit the budget, ready to run.
pub(crate) struct PanelPlan<'a, H> {
    pub(crate) value: &'a Value,
    pub(crate) panel: ResolvedPanel,
    pub(crate) checked: CheckedPanel<'a, H>,
    pub(crate) diagnostic_id: String,
}

/// The typed view of a resolution panel (validated with its document).
pub(crate) fn typed_panel(value: &Value) -> Result<ResolvedPanel, Dropped> {
    serde_json::from_value(value.clone()).map_err(|e| dropped("internal_error", e.to_string()))
}

/// Checks a panel and reserves its calls from the budget (a panel that does not fit is dropped
/// whole), so the budget is spent in resolution order.
pub(crate) fn plan_panel<'a, H>(
    scope: &'a Scope<'a, H>,
    value: &'a Value,
    remaining: &mut usize,
) -> Option<PanelPlan<'a, H>> {
    let diagnostic_id = scope.inner.ids.diagnostic_id();
    let planned = typed_panel(value).and_then(|panel| {
        let checked = check_panel(scope, &panel, value)?;
        let calls = checked.entries.len();
        if calls > *remaining {
            return Err(dropped(
                "resource_budget_exceeded",
                format!("{calls} calls, {remaining} left in this request"),
            ));
        }
        *remaining -= calls;
        Ok((panel, checked))
    });
    match planned {
        Ok((panel, checked)) => Some(PanelPlan {
            value,
            panel,
            checked,
            diagnostic_id,
        }),
        Err(why) => {
            log_drop(scope, value, &diagnostic_id, &why);
            None
        }
    }
}

async fn fill<H: Sync>(
    scope: &Scope<'_, H>,
    plan: &PanelPlan<'_, H>,
    entry: &Entry,
) -> Result<(String, Value), Dropped> {
    let feature = plan.panel.feature.as_str();
    let checked = &plan.checked;
    match entry {
        Entry::Resource {
            key,
            resource,
            input,
        } => Ok((
            key.clone(),
            call_resource(scope, feature, resource, input).await?,
        )),
        Entry::Record {
            key,
            collection,
            id,
        } => Ok((
            key.clone(),
            read_record(scope, checked, feature, collection, id).await?,
        )),
        Entry::Query {
            key,
            collection,
            filter,
            aggregate: Some(aggregate),
            ..
        } => Ok((
            key.clone(),
            run_aggregate(scope, checked, feature, collection, filter, aggregate).await?,
        )),
        Entry::Query {
            key,
            collection,
            filter,
            limit,
            order,
            aggregate: None,
        } => Ok((
            key.clone(),
            run_query(
                scope,
                checked,
                feature,
                collection,
                filter,
                *limit,
                order.as_ref(),
            )
            .await?,
        )),
    }
}

/// Runs a planned panel's calls through the request's limiter. Any failing call drops the whole
/// panel, and its calls that have not started yet are skipped.
pub(crate) async fn run_panel<H: Sync>(
    scope: &Scope<'_, H>,
    limiter: &Semaphore,
    plan: &PanelPlan<'_, H>,
) -> Option<Value> {
    let failed = AtomicBool::new(false);
    let futures: Vec<BoxFuture<'_, Result<(String, Value), Dropped>>> = plan
        .checked
        .entries
        .iter()
        .map(|entry| -> BoxFuture<'_, Result<(String, Value), Dropped>> {
            let failed = &failed;
            Box::pin(async move {
                let _permit = limiter
                    .acquire()
                    .await
                    .map_err(|_| dropped("resolve_failed", "limiter closed"))?;
                if failed.load(Ordering::Relaxed) {
                    return Err(dropped("resolve_failed", "panel dropped"));
                }
                let result = fill(scope, plan, entry).await;
                if result.is_err() {
                    failed.store(true, Ordering::Relaxed);
                }
                result
            })
        })
        .collect();
    let mut data = Map::new();
    for result in join_all(futures).await {
        match result {
            Ok((key, value)) => {
                data.insert(key, value);
            }
            Err(why) => {
                log_drop(scope, plan.value, &plan.diagnostic_id, &why);
                return None;
            }
        }
    }
    let mut served = json!({
        "feature": plan.value["feature"],
        "panelId": plan.value["panelId"],
        "diagnosticId": plan.diagnostic_id,
        "tree": plan.value["tree"],
        "data": data,
    });
    if let Some(boards) = board_access(scope, &plan.panel.tree, &plan.checked) {
        served["boards"] = boards;
    }
    if binds_today(&plan.value["tree"]["root"]) {
        let now_ms = i64::try_from(scope.inner.clock.unix_ms()).unwrap_or(i64::MAX);
        let Some(now) = request_day(now_ms, scope.context.time_zone.as_deref()) else {
            log_drop(
                scope,
                plan.value,
                &plan.diagnostic_id,
                &dropped("internal_error", "no request day"),
            );
            return None;
        };
        served["now"] = json!({ "today": now.today, "timeZone": now.time_zone });
    }
    tracing::info!(
        trace_id = scope.trace_id,
        diagnostic_id = plan.diagnostic_id,
        slot = %scope.slot.name,
        feature = %plan.panel.feature,
        "eachform.slot.panel_served"
    );
    Some(served)
}

/// One panel as it would be served now, or `None` (the submit routes' render gate and refresh).
pub(crate) async fn refresh_panel<H: Sync>(scope: &Scope<'_, H>, value: &Value) -> Option<Value> {
    let mut remaining = MAX_RESOURCE_CALLS;
    let plan = plan_panel(scope, value, &mut remaining)?;
    let limiter = Semaphore::new(MAX_CONCURRENT_RESOURCE_CALLS);
    run_panel(scope, &limiter, &plan).await
}

/// The panels to serve, in the resolution's order.
pub(crate) async fn resolve_panels<H: Sync>(scope: &Scope<'_, H>, panels: &[Value]) -> Vec<Value> {
    let mut remaining = MAX_RESOURCE_CALLS;
    let plans: Vec<PanelPlan<'_, H>> = panels
        .iter()
        .filter_map(|panel| plan_panel(scope, panel, &mut remaining))
        .collect();
    let limiter = Semaphore::new(MAX_CONCURRENT_RESOURCE_CALLS);
    let futures: Vec<BoxFuture<'_, Option<Value>>> = plans
        .iter()
        .map(|plan| -> BoxFuture<'_, Option<Value>> { Box::pin(run_panel(scope, &limiter, plan)) })
        .collect();
    join_all(futures).await.into_iter().flatten().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn today_bindings() {
        assert!(binds_today(
            &json!({"type": "text", "value": {"bind": "now.today"}})
        ));
        assert!(!binds_today(
            &json!({"type": "text", "value": {"bind": "slot.jobId"}})
        ));
    }
}
