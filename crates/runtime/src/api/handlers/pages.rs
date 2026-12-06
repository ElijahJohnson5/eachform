//! `POST /v1/resolve-navigation` and `POST /v1/resolve-page` (pages, ADR-0015).

use std::time::Instant;

use eachform_protocol::{
    NavigationRequest, NavigationResolution, PageRequest, PageResolution, PageSurfaceDefinition,
    ResolvedNavigationEntry, ResolvedPage, decode, semver,
};
use hyper::{Response, StatusCode};
use serde_json::Value;
use tracing::{debug, info, warn};

use super::slots::{build_panel, static_withhold_reason};
use super::{ResponseBody, elapsed_ms, error, json};
use crate::api::{Runtime, Serving};
use crate::installations::{Installation, Installations, page_place};

/// Most entries in one `navigation-resolution`: the schema's `maxItems` for `entries`.
const MAX_NAVIGATION_ENTRIES: usize = 64;

impl Runtime {
    /// `POST /v1/resolve-navigation`: the tenant's installed pages on one page surface that have
    /// a navigation entry and would be served (the same static withholding checks as a page,
    /// without a route context). The host SDK still authorizes every entry for its actor.
    pub(super) fn resolve_navigation(
        &self,
        installations: &Installations,
        body: &[u8],
    ) -> Response<ResponseBody> {
        let started = Instant::now();
        let request: NavigationRequest = match decode(body) {
            Ok(request) => request,
            Err(invalid) => {
                debug!(stage = %invalid.stage(), "navigation request rejected");
                return error(StatusCode::BAD_REQUEST, "invalid_navigation_request");
            }
        };
        let trace_id = request.context.trace_id.clone();
        let surface = match check_surface(
            installations,
            &request.context.app_id,
            &request.context.environment,
            &request.surface,
            &request.surface_version,
        ) {
            Ok(surface) => surface,
            Err(code) => {
                info!(%trace_id, surface = %request.surface, reason = code, "navigation request rejected");
                return error(StatusCode::BAD_REQUEST, code);
            }
        };
        let kill_switch = self.kill_switch();
        let tenant = &request.context.tenant_id;
        let mut entries = Vec::new();
        if !kill_switch.denies_everything() {
            for install in installations.installations(tenant) {
                if kill_switch.disables(tenant, install) {
                    continue;
                }
                for (page_id, page, panel) in install.pages_on(&request.surface) {
                    let Some(navigation) = &page.navigation else {
                        continue;
                    };
                    let admitted =
                        page_admitted(install, &request.surface, &request.surface_version, surface)
                            .and_then(|()| static_withhold_reason(installations, install, panel));
                    if let Err(reason) = admitted {
                        warn!(%trace_id, surface = %request.surface, feature = install.feature_id(), page = page_id, reason, "navigation entry withheld");
                        continue;
                    }
                    entries.push(ResolvedNavigationEntry {
                        feature: install.feature_id().to_owned(),
                        page: page_id.to_owned(),
                        slug: page.slug.clone(),
                        title: page.title.clone(),
                        navigation: navigation.clone(),
                        audience: page.audience.clone(),
                    });
                }
            }
        }
        entries.sort_by(|a, b| {
            (a.navigation.order, &a.feature, &a.page).cmp(&(
                b.navigation.order,
                &b.feature,
                &b.page,
            ))
        });
        entries.truncate(MAX_NAVIGATION_ENTRIES);
        info!(
            %trace_id,
            surface = %request.surface,
            generation = installations.generation(),
            entries = entries.len(),
            elapsed_ms = elapsed_ms(started),
            "navigation resolved"
        );
        json(
            StatusCode::OK,
            &NavigationResolution {
                generation: installations.generation(),
                trace_id,
                entries,
            },
        )
    }

    /// `POST /v1/resolve-page`: the tenant's page with the requested slug on one page surface,
    /// with the same withholding rules as a slot panel. No page, a disabled feature and a
    /// withheld page all answer the same way: a resolution without `page`.
    pub(super) fn resolve_page(
        &self,
        installations: &Installations,
        body: &[u8],
    ) -> Response<ResponseBody> {
        let started = Instant::now();
        let request: PageRequest = match decode(body) {
            Ok(request) => request,
            Err(invalid) => {
                debug!(stage = %invalid.stage(), "page request rejected");
                return error(StatusCode::BAD_REQUEST, "invalid_page_request");
            }
        };
        let trace_id = request.context.trace_id.clone();
        let rejected = |code: &'static str| {
            info!(%trace_id, surface = %request.surface, reason = code, "page request rejected");
            error(StatusCode::BAD_REQUEST, code)
        };
        let surface = match check_surface(
            installations,
            &request.context.app_id,
            &request.context.environment,
            &request.surface,
            &request.surface_version,
        ) {
            Ok(surface) => surface,
            Err(code) => return rejected(code),
        };
        let page_context = Value::Object(request.page_context.clone());
        if installations
            .validate(&surface.context, &page_context)
            .is_err()
        {
            return rejected("invalid_page_context");
        }
        let kill_switch = self.kill_switch();
        let tenant = &request.context.tenant_id;
        let mut page = None;
        if !kill_switch.denies_everything() {
            let found = installations
                .installations(tenant)
                .iter()
                .filter(|install| !kill_switch.disables(tenant, install))
                .find_map(|install| {
                    install
                        .pages_on(&request.surface)
                        .find(|(_, page, _)| page.slug == request.slug)
                        .map(|found| (install, found))
                });
            if let Some((install, (page_id, definition, panel))) = found {
                let resolved =
                    page_admitted(install, &request.surface, &request.surface_version, surface)
                        .and_then(|()| {
                            build_panel(installations, install, panel, &request.page_context)
                        });
                match resolved {
                    Ok(panel) => {
                        let tree = |id: &str| {
                            install
                                .pages_on(&request.surface)
                                .find(|(other, _, _)| *other == id)
                                .and_then(|(_, _, panel)| serde_json::to_value(&panel.tree).ok())
                        };
                        let (trail, parents) = page_place(&install.manifest().pages, page_id, tree);
                        page = Some(ResolvedPage {
                            slug: definition.slug.clone(),
                            title: definition.title.clone(),
                            trail,
                            parents,
                            navigation: definition.navigation.clone(),
                            audience: definition.audience.clone(),
                            panel,
                        });
                    }
                    Err(reason) => {
                        warn!(%trace_id, surface = %request.surface, feature = install.feature_id(), page = page_id, reason, "page withheld");
                    }
                }
            }
        }
        info!(
            %trace_id,
            surface = %request.surface,
            generation = installations.generation(),
            found = page.is_some(),
            elapsed_ms = elapsed_ms(started),
            "page resolved"
        );
        json(
            StatusCode::OK,
            &PageResolution {
                generation: installations.generation(),
                trace_id,
                page,
            },
        )
    }
}

/// The page surface a request names, after the context and version checks shared by both page
/// routes.
fn check_surface<'a>(
    installations: &'a Installations,
    app_id: &str,
    environment: &str,
    surface: &str,
    surface_version: &str,
) -> Result<&'a PageSurfaceDefinition, &'static str> {
    if app_id != installations.app_id() || environment != installations.environment() {
        return Err("context_mismatch");
    }
    let Some(definition) = installations.page_surface(surface) else {
        return Err("unknown_page_surface");
    };
    if definition.version != surface_version {
        return Err("page_surface_version_mismatch");
    }
    Ok(definition)
}

/// A page is withheld when its manifest's `requires.pageSurfaces` range does not admit the
/// surface version or the installation lacks a permission the surface needs.
fn page_admitted(
    install: &Installation,
    name: &str,
    surface_version: &str,
    surface: &PageSurfaceDefinition,
) -> Result<(), &'static str> {
    let admits = install
        .manifest()
        .requires
        .page_surfaces
        .get(name)
        .is_some_and(|range| semver::satisfies(range, surface_version));
    if !admits {
        return Err("page surface version not admitted by the manifest");
    }
    if !surface
        .permissions
        .iter()
        .all(|permission| install.grants().contains(permission))
    {
        return Err("page surface permission not granted");
    }
    Ok(())
}

/// Managed mode without a servable generation: a valid navigation request has no entries.
pub(super) fn navigation_without_state(serving: &Serving, body: &[u8]) -> Response<ResponseBody> {
    let request: NavigationRequest = match decode(body) {
        Ok(request) => request,
        Err(_) => return error(StatusCode::BAD_REQUEST, "invalid_navigation_request"),
    };
    let generation = match serving {
        Serving::Expired(active) => active.installations().generation(),
        _ => 0,
    };
    warn!(trace_id = %request.context.trace_id, surface = %request.surface, generation, "navigation resolves to nothing: no servable snapshot");
    json(
        StatusCode::OK,
        &NavigationResolution {
            generation,
            trace_id: request.context.trace_id,
            entries: Vec::new(),
        },
    )
}

/// Managed mode without a servable generation: a valid page request finds no page.
pub(super) fn page_without_state(serving: &Serving, body: &[u8]) -> Response<ResponseBody> {
    let request: PageRequest = match decode(body) {
        Ok(request) => request,
        Err(_) => return error(StatusCode::BAD_REQUEST, "invalid_page_request"),
    };
    let generation = match serving {
        Serving::Expired(active) => active.installations().generation(),
        _ => 0,
    };
    warn!(trace_id = %request.context.trace_id, surface = %request.surface, generation, "page resolves to nothing: no servable snapshot");
    json(
        StatusCode::OK,
        &PageResolution {
            generation,
            trace_id: request.context.trace_id,
            page: None,
        },
    )
}
