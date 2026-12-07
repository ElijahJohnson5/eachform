//! Live read-only preview of a Studio draft's page (E4, ADR-0030) on the host's side, as the TS
//! SDK's `studio-preview.ts`: the draft page's data, read with the host's own checks **as the
//! signed-in administrator**, and nothing else.
//!
//! - The request's host session must still be the Studio author (tenant and actor), an admin.
//! - The page's surface (or the slot a panel goes in, or the region of a layout) must be
//!   registered and its context must pass the schema; a page surface's rule must allow `open`.
//! - Every resource must be **authorable** in the capability catalog, and the panel goes
//!   through exactly the slot panel checks (allowlists, access classes, record rules).
//! - Records are read only from collections the **installed** revision stores; a collection
//!   only the draft has holds no records yet, so its lists are empty. Nothing is written: the
//!   pipeline only reads (no form or action runs in a resolution).
//!
//! Nothing here logs a value: withheld previews are logged by reason only.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

use bytes::Bytes;
use eachform_protocol::{DEFAULT_QUERY_LIMIT, Document, Measure, validate_value};
use serde_json::{Map, Value, json};

use crate::aggregate::aggregate_records;
use crate::authorize::{PageCall, PageOperation};
use crate::context::{ResolveContext, TrustedContext};
use crate::effects::BoxFuture;
use crate::pages::page_authorized;
use crate::panels::{Scope, resolve_panels};
use crate::regions::region_tree_problems;
use crate::server::Inner;

type Object = Map<String, Value>;

/// One page of a draft, as the engine lowered it.
#[derive(Debug, Clone)]
pub(crate) struct PreviewPage {
    pub(crate) feature: String,
    pub(crate) id: String,
    pub(crate) slug: String,
    pub(crate) title: String,
    /// The page surface, the slot of a panel, or the region of a layout; `None`: the host's
    /// only page surface.
    pub(crate) surface: Option<String>,
    pub(crate) audience: Option<Vec<String>>,
    pub(crate) tree: Value,
    pub(crate) region: bool,
}

pub(crate) struct PreviewInput<'a> {
    pub(crate) request: &'a http::Request<Bytes>,
    pub(crate) author: &'a TrustedContext,
    pub(crate) page: PreviewPage,
    pub(crate) page_context: &'a Object,
    /// The installed revision's `feature-storage` (`None`: nothing installed, no records).
    pub(crate) installed: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum PreviewOutcome {
    Page(Value),
    Region(Value),
    NotFound,
    Refused(&'static str),
    ContextChanged,
    Unavailable,
}

/// A host's live preview (this server's own, per request).
pub(crate) trait PreviewSource: Send + Sync {
    fn preview<'a>(&'a self, input: PreviewInput<'a>) -> BoxFuture<'a, PreviewOutcome>;
}

/// This server's preview for one request.
pub(crate) struct ServerPreview<'a, H> {
    pub(crate) inner: &'a Inner<H>,
    pub(crate) resolver: &'a dyn ResolveContext<H>,
    pub(crate) authorable: &'a BTreeSet<String>,
}

impl<H: Send + Sync> PreviewSource for ServerPreview<'_, H> {
    fn preview<'a>(&'a self, input: PreviewInput<'a>) -> BoxFuture<'a, PreviewOutcome> {
        Box::pin(resolve_preview(self, input))
    }
}

/// A `slot.*` binding looked up in the page context (own members only), or a literal.
fn context_value(expression: &Value, page_context: &Object) -> Value {
    let Value::Object(members) = expression else {
        return expression.clone();
    };
    let Some(path) = members
        .get("bind")
        .and_then(Value::as_str)
        .and_then(|p| p.strip_prefix("slot."))
    else {
        return Value::Null;
    };
    let mut current = page_context;
    let mut segments = path.split('.').peekable();
    while let Some(segment) = segments.next() {
        let Some(value) = current.get(segment) else {
            return Value::Null;
        };
        if segments.peek().is_none() {
            return value.clone();
        }
        let Value::Object(next) = value else {
            return Value::Null;
        };
        current = next;
    }
    Value::Null
}

fn scalar(value: Value) -> Option<Value> {
    match &value {
        Value::String(text) if text.chars().count() <= 500 => Some(value),
        Value::Number(_) | Value::Bool(_) => Some(value),
        _ => None,
    }
}

fn is_record_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// The tree's reads for the page context, reads only: the panel to resolve and the data keys of
/// queries over collections nothing is stored in yet; `None` when a record the page is about
/// cannot exist.
fn preview_reads(
    page: &PreviewPage,
    tree: &Value,
    page_context: &Object,
    installed: Option<&Value>,
) -> Option<(Value, Vec<String>)> {
    let stored = |name: &str| {
        installed
            .and_then(|storage| storage.get("collections"))
            .and_then(|collections| collections.get(name))
    };
    let mut data = Object::new();
    let mut collections = Object::new();
    let mut empty = Vec::new();
    let sources = tree
        .get("data")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for (key, source) in &sources {
        if let Some(resource) = source.get("resource") {
            let input: Object = source
                .get("input")
                .and_then(Value::as_object)
                .map(|input| {
                    input
                        .iter()
                        .map(|(field, value)| (field.clone(), context_value(value, page_context)))
                        .collect()
                })
                .unwrap_or_default();
            data.insert(key.clone(), json!({ "resource": resource, "input": input }));
        } else if let Some(query) = source.get("query") {
            let collection = query
                .get("collection")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let Some(declared) = stored(collection) else {
                empty.push(key.clone());
                continue;
            };
            let mut filter = Object::new();
            for (field, expression) in query
                .get("where")
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
            {
                filter.insert(
                    field.clone(),
                    scalar(context_value(expression, page_context))?,
                );
            }
            collections.insert(collection.to_owned(), declared.clone());
            let limit = query
                .get("limit")
                .cloned()
                .unwrap_or(json!(DEFAULT_QUERY_LIMIT));
            data.insert(
                key.clone(),
                json!({ "query": { "collection": collection, "where": filter, "limit": limit } }),
            );
        } else {
            let record = source.get("record")?;
            let collection = record
                .get("collection")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let declared = stored(collection)?;
            let id = context_value(record.get("id").unwrap_or(&Value::Null), page_context);
            let id = id.as_str().filter(|id| is_record_id(id))?;
            collections.insert(collection.to_owned(), declared.clone());
            data.insert(
                key.clone(),
                json!({ "record": { "collection": collection, "id": id } }),
            );
        }
    }
    let mut panel = json!({
        "feature": page.feature,
        "panelId": page.id,
        "tree": tree,
        "data": data,
    });
    if !collections.is_empty() {
        panel["collections"] = Value::Object(collections);
    }
    Some((panel, empty))
}

/// Drop reasons answered as a uniform not-found, or as a refusal.
fn drop_outcome(reason: &str) -> PreviewOutcome {
    match reason {
        "resource_not_allowed_in_slot" | "unknown_resource" => {
            PreviewOutcome::Refused("resource_not_allowed")
        }
        "collection_without_access" | "access_class_unknown" | "operation_not_allowed" => {
            PreviewOutcome::Refused("collection_not_allowed")
        }
        "unauthorized" | "not_found" | "record_unauthorized" | "collection_not_granted" => {
            PreviewOutcome::NotFound
        }
        _ => PreviewOutcome::Unavailable,
    }
}

fn withheld(
    page: &PreviewPage,
    trace_id: &str,
    reason: &str,
    outcome: PreviewOutcome,
) -> PreviewOutcome {
    tracing::info!(
        trace_id,
        feature = %page.feature,
        page = %page.id,
        surface = page.surface.as_deref().unwrap_or_default(),
        reason,
        "eachform.studio.preview_withheld"
    );
    outcome
}

/// Resolves one draft page with live data, read only, for the Studio author (see the module).
pub(crate) async fn resolve_preview<H: Send + Sync>(
    source: &ServerPreview<'_, H>,
    input: PreviewInput<'_>,
) -> PreviewOutcome {
    let inner = source.inner;
    let page = &input.page;
    let trace_id = inner.ids.trace_id();
    let out = |reason: &str, outcome| withheld(page, &trace_id, reason, outcome);
    // The host's own answer for this request, not the relay's: the same tenant and actor.
    let resolved = match source.resolver.resolve(input.request).await {
        Ok(Some(resolved)) => resolved,
        Ok(None) => return out("context_changed", PreviewOutcome::ContextChanged),
        Err(_) => return out("context_failed", PreviewOutcome::Unavailable),
    };
    let trusted = &resolved.context;
    if trusted.tenant_id != input.author.tenant_id
        || trusted.actor.id != input.author.actor.id
        || !trusted.actor.roles.iter().any(|role| role == "admin")
    {
        return out("context_changed", PreviewOutcome::ContextChanged);
    }
    let registry = &inner.registry;
    let region = match (&page.surface, page.region) {
        (Some(name), true) => registry.slot(name).filter(|slot| slot.region.is_some()),
        _ => None,
    };
    let surface = match (&page.surface, page.region) {
        (_, true) => None,
        (None, false) if registry.page_surfaces.len() == 1 => registry.page_surfaces.first(),
        (None, false) => None,
        (Some(name), false) => registry.page_surface(name),
    };
    // A panel in a host slot: only a slot whose records go through access classes.
    let panel_slot = match (&page.surface, surface, page.region) {
        (Some(name), None, false) => registry
            .slot(name)
            .filter(|slot| !slot.access_classes.is_empty()),
        _ => None,
    };
    let schema = surface
        .map(|surface| &surface.context)
        .or(region.map(|slot| &slot.context))
        .or(panel_slot.map(|slot| &slot.context));
    let context_value = Value::Object(input.page_context.clone());
    if schema.is_none_or(|schema| schema.check(&context_value).is_some()) {
        return out("surface", PreviewOutcome::NotFound);
    }
    if validate_value(Document::UiTree, &page.tree).is_err() {
        return out("invalid_tree", PreviewOutcome::Refused("invalid_tree"));
    }
    if let Some(definition) = region.and_then(|slot| slot.region.as_ref())
        && !region_tree_problems(&page.tree, &definition.blocks).is_empty()
    {
        return out("invalid_tree", PreviewOutcome::Refused("invalid_tree"));
    }
    let sources = page.tree.get("data").and_then(Value::as_object);
    let unauthorable = sources.into_iter().flatten().any(|(_, data)| {
        data.get("resource")
            .and_then(Value::as_str)
            .is_some_and(|resource| !source.authorable.contains(resource))
    });
    if unauthorable {
        return out(
            "resource_not_authorable",
            PreviewOutcome::Refused("resource_not_authorable"),
        );
    }
    if let Some(audience) = &page.audience
        && !audience
            .iter()
            .any(|role| trusted.actor.roles.contains(role))
    {
        return out("audience", PreviewOutcome::NotFound);
    }
    let Some((panel, empty)) = preview_reads(
        page,
        &page.tree,
        input.page_context,
        input.installed.as_ref(),
    ) else {
        return out("record", PreviewOutcome::NotFound);
    };
    if let Some(surface) = surface {
        let call = PageCall {
            context: trusted,
            host: &resolved.host,
            surface: &surface.name,
            feature: &page.feature,
            page: &page.id,
            slug: &page.slug,
            operation: PageOperation::Open,
            trace_id: &trace_id,
        };
        if !page_authorized(inner, surface, &call).await {
            return out("unauthorized", PreviewOutcome::NotFound);
        }
    }
    let drops = OnceLock::new();
    let mut scope = match (surface, region, panel_slot) {
        (Some(surface), _, _) => Scope::page(inner, surface, &resolved, &trace_id),
        (None, Some(slot), _) => match &slot.region {
            Some(definition) => Scope::region(inner, slot, definition, &resolved, &trace_id),
            None => return out("surface", PreviewOutcome::NotFound),
        },
        (None, None, Some(slot)) => Scope::slot(inner, slot, &resolved, &trace_id),
        (None, None, None) => return out("surface", PreviewOutcome::NotFound),
    };
    scope.drops = Some(&drops);
    let Some(mut served) = resolve_panels(&scope, std::slice::from_ref(&panel))
        .await
        .into_iter()
        .next()
    else {
        let reason = drops.get().copied().unwrap_or("internal_error");
        return out(reason, drop_outcome(reason));
    };
    for key in empty {
        let aggregate = sources
            .and_then(|data| data.get(&key))
            .and_then(|source| source.get("query"))
            .and_then(|query| query.get("aggregate"))
            .and_then(|aggregate| {
                serde_json::from_value::<BTreeMap<String, Measure>>(aggregate.clone()).ok()
            });
        let value = match aggregate {
            Some(aggregate) => aggregate_records(&aggregate, &[], false),
            None => json!({ "items": [], "truncated": false }),
        };
        if let Some(data) = served.get_mut("data").and_then(Value::as_object_mut) {
            data.insert(key, value);
        }
    }
    if let Some(slot) = region {
        tracing::info!(trace_id, feature = %page.feature, page = %page.id, "eachform.studio.preview_served");
        return PreviewOutcome::Region(json!({ "name": slot.name, "panel": served }));
    }
    let view = json!({ "slug": page.slug, "title": page.title, "panel": served });
    if validate_value(Document::PageResponse, &json!({ "page": view })).is_err() {
        return out("invalid_page", PreviewOutcome::Unavailable);
    }
    tracing::info!(trace_id, feature = %page.feature, page = %page.id, "eachform.studio.preview_served");
    PreviewOutcome::Page(view)
}
