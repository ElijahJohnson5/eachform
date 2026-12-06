//! Pages and navigation on host page surfaces (ADR-0015, the TS SDK's `page-route.ts`).
//!
//! - [`resolve_page`]: one page by path or slug for a server-rendered route: a signed
//!   `resolve-page` call, the page's audience and the surface's rule (`open`), then the page's
//!   panel through exactly the slot panel checks with the surface's access classes. No page, a
//!   refused page and a dropped panel are the same `not_found`.
//! - [`list_navigation`]: the navigation entries this actor may see: a signed
//!   `resolve-navigation` per surface, each entry kept if its audience shares a role with the
//!   actor and the surface's rule allows `navigate`. An outage lists nothing.
//!
//! Navigation and direct reads are authorized independently: a listed entry never lets a page
//! render, and a page that renders was authorized for that request.

use eachform_protocol::{Document, PROTOCOL_VERSION};
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::authorize::{PageCall, PageOperation};
use crate::browser::{RouteError, route_error};
use crate::context::{Resolved, TrustedContext, host_context};
use crate::effects::{BoxFuture, Either, join_all, race};
use crate::handler::call_route;
use crate::panels::{RESOURCE_TIMEOUT_MS, Scope, resolve_panels};
use crate::registry::RegisteredPageSurface;
use crate::resource::Authorization;
use crate::server::Inner;

const MAX_PAGE_DEPTH: usize = 3;
const MAX_SLUG_LENGTH: usize = 64;

/// The result of [`crate::EachformServer::resolve_page`]: plain JSON for the host's route.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PageResult {
    /// The page to render, its own path and whether the request named it by that path (when
    /// not, redirect to `path`).
    Ok {
        page: Value,
        path: Vec<String>,
        canonical: bool,
    },
    /// No such page for this actor: render the host's ordinary 404.
    NotFound,
    /// The runtime could not answer: quote the diagnostic id.
    Unavailable {
        #[serde(rename = "diagnosticId")]
        diagnostic_id: String,
    },
}

/// What [`crate::EachformServer::resolve_page`] looks up.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PageLookup {
    pub surface: String,
    /// The requested path (`equipment/equipment-checkout` or a catch-all route's segments).
    /// The page is its last slug; any other path than the page's own (or its slug alone) is
    /// not found. `path` wins over `slug`.
    pub path: Option<Vec<String>>,
    /// The page's slug alone (a flat route).
    pub slug: Option<String>,
    /// The route context hint (e.g. `{ jobId }` from the URL), validated against the surface.
    pub page_context: Map<String, Value>,
}

/// One navigation entry the actor may see. Build the link from `surface` and `slug`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NavigationItem {
    pub surface: String,
    pub feature: String,
    pub page: String,
    pub slug: String,
    pub title: String,
    pub label: String,
    pub order: i64,
}

/// `^[a-z0-9]+(-[a-z0-9]+)*$`, at most 64.
pub(crate) fn is_page_slug(segment: &str) -> bool {
    segment.len() <= MAX_SLUG_LENGTH
        && segment.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}

/// The segments of a requested path, or `None` when it cannot name a page.
fn parse_page_path(segments: &[String]) -> Option<Vec<String>> {
    if segments.is_empty() || segments.len() > MAX_PAGE_DEPTH {
        return None;
    }
    if !segments.iter().all(|s| is_page_slug(s)) {
        return None;
    }
    let distinct = segments
        .iter()
        .enumerate()
        .all(|(i, s)| !segments[..i].contains(s));
    distinct.then(|| segments.to_vec())
}

/// A page's own path: its parents' slugs, top first, then its slug.
fn page_path(slug: &str, parents: Option<&Map<String, Value>>) -> Vec<String> {
    let mut path = vec![slug.to_owned()];
    let up = |of: &str| parents.and_then(|p| p.get(of)).and_then(Value::as_str);
    let mut next = up(slug);
    while let Some(parent) = next {
        if path.len() >= MAX_PAGE_DEPTH {
            break;
        }
        path.insert(0, parent.to_owned());
        next = up(parent);
    }
    path
}

fn in_audience(audience: &Value, context: &TrustedContext) -> bool {
    let Some(roles) = audience.get("roles").and_then(Value::as_array) else {
        return true;
    };
    roles
        .iter()
        .filter_map(Value::as_str)
        .any(|role| context.actor.roles.iter().any(|r| r == role))
}

/// The surface's rule, allowed only by `Allow` within the deadline.
pub(crate) async fn page_authorized<H>(
    inner: &Inner<H>,
    surface: &RegisteredPageSurface<H>,
    call: &PageCall<'_, H>,
) -> bool {
    let Some(rule) = &surface.authorize else {
        return false;
    };
    let deadline = inner.clock.deadline_ms() + RESOURCE_TIMEOUT_MS;
    match race(inner.clock.sleep_until(deadline), rule.authorize(call)).await {
        Either::Right(Ok(Authorization::Allow)) => true,
        Either::Right(Ok(Authorization::Deny)) => false,
        Either::Left(()) | Either::Right(Err(_)) => {
            tracing::warn!(trace_id = call.trace_id, surface = %surface.name, feature = call.feature, page = call.page, operation = call.operation.as_str(), "eachform.page.authorize_failed");
            false
        }
    }
}

/// The registered surface for a name, with the page context validated.
pub(crate) fn look_up_surface<'a, H>(
    inner: &'a Inner<H>,
    name: &str,
    page_context: &Map<String, Value>,
) -> Result<&'a RegisteredPageSurface<H>, RouteError> {
    let surface = inner.registry.page_surface(name).ok_or_else(|| {
        route_error(
            "not_found",
            format!("page surface {name} is not registered"),
        )
    })?;
    if let Some(problems) = surface.context.check(&Value::Object(page_context.clone())) {
        return Err(route_error(
            "bad_request",
            format!("pageContext {}", problems.join("; ")),
        ));
    }
    Ok(surface)
}

/// The page for (surface, slug) as the runtime resolves it for this tenant now, admitted by its
/// audience and the surface's rule (`open`), or `None`. Its panel is not served yet.
pub(crate) async fn admit_page<H: Sync>(
    inner: &Inner<H>,
    resolved: &Resolved<H>,
    surface: &RegisteredPageSurface<H>,
    slug: &str,
    page_context: &Map<String, Value>,
    trace_id: &str,
) -> Result<Option<Value>, RouteError> {
    let request = json!({
        "protocol": PROTOCOL_VERSION,
        "surface": surface.name,
        "surfaceVersion": surface.version,
        "slug": slug,
        "context": host_context(&inner.app_id, &inner.environment, &resolved.context, trace_id),
        "pageContext": page_context,
    });
    let mut resolution = call_route(
        inner,
        "/v1/resolve-page",
        &request,
        (Document::PageRequest, Document::PageResolution),
        trace_id,
        None,
    )
    .await?;
    let page = resolution["page"].take();
    if page.is_null() {
        return Ok(None);
    }
    let feature = page["panel"]["feature"].as_str().unwrap_or_default();
    let page_id = page["panel"]["panelId"].as_str().unwrap_or_default();
    if page["slug"].as_str() != Some(slug) {
        tracing::warn!(
            trace_id,
            feature,
            page = page_id,
            reason = "slug_mismatch",
            "eachform.page.withheld"
        );
        return Ok(None);
    }
    if !in_audience(&page["audience"], &resolved.context) {
        tracing::info!(
            trace_id,
            feature,
            page = page_id,
            reason = "audience",
            "eachform.page.withheld"
        );
        return Ok(None);
    }
    let call = PageCall {
        context: &resolved.context,
        host: &resolved.host,
        surface: &surface.name,
        feature,
        page: page_id,
        slug,
        operation: PageOperation::Open,
        trace_id,
    };
    if !page_authorized(inner, surface, &call).await {
        tracing::info!(
            trace_id,
            feature,
            page = page_id,
            reason = "unauthorized",
            "eachform.page.withheld"
        );
        return Ok(None);
    }
    Ok(Some(page))
}

/// The page for (surface, slug), admitted and served for this actor, or `None`.
pub(crate) async fn resolve_page_for<H: Sync>(
    inner: &Inner<H>,
    resolved: &Resolved<H>,
    surface: &RegisteredPageSurface<H>,
    slug: &str,
    page_context: &Map<String, Value>,
    trace_id: &str,
) -> Result<Option<Value>, RouteError> {
    let Some(page) = admit_page(inner, resolved, surface, slug, page_context, trace_id).await?
    else {
        return Ok(None);
    };
    let scope = Scope::page(inner, surface, resolved, trace_id);
    let served = resolve_panels(&scope, std::slice::from_ref(&page["panel"])).await;
    let Some(panel) = served.into_iter().next() else {
        return Ok(None);
    };
    let mut view = Map::new();
    view.insert("slug".to_owned(), page["slug"].clone());
    view.insert("title".to_owned(), page["title"].clone());
    for key in ["trail", "parents"] {
        if let Some(value) = page.get(key) {
            view.insert(key.to_owned(), value.clone());
        }
    }
    view.insert("panel".to_owned(), panel);
    Ok(Some(Value::Object(view)))
}

pub(crate) async fn resolve_page<H: Sync>(
    inner: &Inner<H>,
    resolved: Option<&Resolved<H>>,
    lookup: &PageLookup,
) -> Result<PageResult, crate::error::ConfigError> {
    let Some(resolved) = resolved else {
        return Ok(PageResult::NotFound);
    };
    let trace_id = inner.ids.trace_id();
    let requested = match (&lookup.path, &lookup.slug) {
        (Some(path), _) => parse_page_path(path),
        (None, Some(slug)) if is_page_slug(slug) => Some(vec![slug.clone()]),
        _ => None,
    };
    let Some((requested, slug)) = requested.and_then(|r| r.last().cloned().map(|s| (r, s))) else {
        return Ok(PageResult::NotFound);
    };
    let Some(surface) = inner.registry.page_surface(&lookup.surface) else {
        return Err(crate::error::ConfigError::new(format!(
            "page surface {} is not registered",
            lookup.surface
        )));
    };
    if surface
        .context
        .check(&Value::Object(lookup.page_context.clone()))
        .is_some()
    {
        return Ok(PageResult::NotFound);
    }
    match resolve_page_for(
        inner,
        resolved,
        surface,
        &slug,
        &lookup.page_context,
        &trace_id,
    )
    .await
    {
        Ok(Some(page)) => {
            let path = page_path(
                page["slug"].as_str().unwrap_or_default(),
                page["parents"].as_object(),
            );
            let canonical = requested == path;
            if !canonical && requested.len() > 1 {
                return Ok(PageResult::NotFound);
            }
            Ok(PageResult::Ok {
                page,
                path,
                canonical,
            })
        }
        Ok(None) => Ok(PageResult::NotFound),
        Err(error) => {
            let diagnostic_id = inner.ids.diagnostic_id();
            tracing::warn!(trace_id, diagnostic_id, surface = %surface.name, detail = %error.log, "eachform.page.unavailable");
            Ok(PageResult::Unavailable { diagnostic_id })
        }
    }
}

async fn surface_entries<H: Sync>(
    inner: &Inner<H>,
    resolved: &Resolved<H>,
    surface: &RegisteredPageSurface<H>,
) -> Vec<NavigationItem> {
    let trace_id = inner.ids.trace_id();
    let request = json!({
        "protocol": PROTOCOL_VERSION,
        "surface": surface.name,
        "surfaceVersion": surface.version,
        "context": host_context(&inner.app_id, &inner.environment, &resolved.context, &trace_id),
    });
    let resolution = match call_route(
        inner,
        "/v1/resolve-navigation",
        &request,
        (Document::NavigationRequest, Document::NavigationResolution),
        &trace_id,
        None,
    )
    .await
    {
        Ok(resolution) => resolution,
        Err(error) => {
            tracing::warn!(trace_id, surface = %surface.name, detail = %error.log, "eachform.navigation.unavailable");
            return Vec::new();
        }
    };
    let entries = resolution["entries"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let checks: Vec<BoxFuture<'_, bool>> = entries
        .iter()
        .map(|entry| -> BoxFuture<'_, bool> {
            let trace_id = trace_id.as_str();
            Box::pin(async move {
                if !in_audience(&entry["audience"], &resolved.context) {
                    return false;
                }
                let call = PageCall {
                    context: &resolved.context,
                    host: &resolved.host,
                    surface: &surface.name,
                    feature: entry["feature"].as_str().unwrap_or_default(),
                    page: entry["page"].as_str().unwrap_or_default(),
                    slug: entry["slug"].as_str().unwrap_or_default(),
                    operation: PageOperation::Navigate,
                    trace_id,
                };
                page_authorized(inner, surface, &call).await
            })
        })
        .collect();
    let allowed = join_all(checks).await;
    entries
        .iter()
        .zip(allowed)
        .filter(|(_, allowed)| *allowed)
        .map(|(entry, _)| NavigationItem {
            surface: surface.name.clone(),
            feature: entry["feature"].as_str().unwrap_or_default().to_owned(),
            page: entry["page"].as_str().unwrap_or_default().to_owned(),
            slug: entry["slug"].as_str().unwrap_or_default().to_owned(),
            title: entry["title"].as_str().unwrap_or_default().to_owned(),
            label: entry["navigation"]["label"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            order: entry["navigation"]["order"].as_i64().unwrap_or_default(),
        })
        .collect()
}

pub(crate) async fn list_navigation<H: Sync>(
    inner: &Inner<H>,
    resolved: Option<&Resolved<H>>,
    surface: Option<&str>,
) -> Vec<NavigationItem> {
    let Some(resolved) = resolved else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for registered in &inner.registry.page_surfaces {
        if registered.navigation.is_none() || surface.is_some_and(|s| s != registered.name) {
            continue;
        }
        items.extend(surface_entries(inner, resolved, registered).await);
    }
    items.sort_by(|a, b| {
        a.order
            .cmp(&b.order)
            .then_with(|| a.feature.cmp(&b.feature))
            .then_with(|| a.page.cmp(&b.page))
    });
    items
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_and_slugs() {
        assert!(is_page_slug("equipment-checkout") && !is_page_slug("a--b") && !is_page_slug("A"));
        let path = |s: &str| s.split('/').map(str::to_owned).collect::<Vec<_>>();
        assert_eq!(parse_page_path(&path("a/b")), Some(path("a/b")));
        assert_eq!(parse_page_path(&path("a/a")), None);
        assert_eq!(parse_page_path(&path("a/b/c/d")), None);
        let parents = json!({"child": "parent", "parent": "top"});
        assert_eq!(
            page_path("child", parents.as_object()),
            path("top/parent/child")
        );
    }
}
