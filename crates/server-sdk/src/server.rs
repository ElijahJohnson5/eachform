//! The server: built once at startup from its registrations and settings, then shared (it is a
//! cheap `Clone`) by every request handler and guarded operation.

use std::collections::BTreeMap;
use std::sync::Arc;

use bytes::Bytes;
use serde_json::Value;

use crate::actions::ActionsState;
use crate::body::EachformBody;
use crate::builder::EachformServerBuilder;
use crate::catalog::{ExportedCatalog, export_catalog};
use crate::context::{ResolveContext, Resolved, TrustedContext};
use crate::contract::{ExportedContract, export_bundle};
use crate::decision::GuardDecision;
use crate::effects::{Clock, Ids};
use crate::error::ConfigError;
use crate::guard::{GuardCall, evaluate_guard};
use crate::guard_error::GuardBlocked;
use crate::handler::{handle_slot_request, handle_streaming};
use crate::health::{RuntimeHealth, runtime_health};
use crate::index::{IndexCache, IndexRefresh, InstallationIndexStatus};
use crate::menus::{NavigationMenu, resolve_navigation};
use crate::pages::{NavigationItem, PageLookup, PageResult, list_navigation, resolve_page};
use crate::regions::{RegionResolution, resolve_region};
use crate::registry::Registry;
use crate::runtime::ResolvedRuntime;
use crate::storage::StorageService;
use crate::studio::StudioRelay;
use crate::submit_audit::AuditSink;

/// The default base path of the browser routes.
pub const DEFAULT_BASE_PATH: &str = "/api/eachform";

/// Everything a server holds.
pub(crate) struct Inner<H> {
    pub(crate) app_id: String,
    pub(crate) environment: String,
    pub(crate) registry: Registry<H>,
    pub(crate) runtime: Option<Arc<ResolvedRuntime>>,
    /// The guard fleet (ADR-0021), by member name.
    pub(crate) fleet: BTreeMap<String, Arc<ResolvedRuntime>>,
    pub(crate) index: Option<Arc<IndexCache>>,
    pub(crate) clock: Arc<dyn Clock>,
    pub(crate) ids: Arc<dyn Ids>,
    pub(crate) allowed_origins: Option<Vec<String>>,
    pub(crate) base_path: String,
    pub(crate) storage: Option<StorageService>,
    pub(crate) audit: Option<AuditSink>,
    pub(crate) actions: ActionsState,
    /// The Studio relay (`studio`), shared with the turns it runs in the background.
    pub(crate) studio: Option<Arc<StudioRelay>>,
}

/// The Eachform host SDK for one app and environment. `H` is the host's own session or actor
/// type: it reaches the host's resource callbacks and never the runtime.
pub struct EachformServer<H> {
    pub(crate) inner: Arc<Inner<H>>,
}

impl<H> Clone for EachformServer<H> {
    fn clone(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
        }
    }
}

impl<H> std::fmt::Debug for EachformServer<H> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EachformServer")
            .field("app_id", &self.inner.app_id)
            .field("environment", &self.inner.environment)
            .field("runtime", &self.inner.runtime)
            .finish_non_exhaustive()
    }
}

impl<H: Send + Sync + 'static> EachformServer<H> {
    /// A builder for `app_id` in `environment`.
    pub fn builder(
        app_id: impl Into<String>,
        environment: impl Into<String>,
    ) -> EachformServerBuilder<H> {
        EachformServerBuilder::new(app_id.into(), environment.into())
    }

    /// The app id.
    #[must_use]
    pub fn app_id(&self) -> &str {
        &self.inner.app_id
    }

    /// The environment name.
    #[must_use]
    pub fn environment(&self) -> &str {
        &self.inner.environment
    }

    /// The validated contract bundle, its canonical JSON and digest.
    ///
    /// # Errors
    ///
    /// The bundle does not validate (a bug: every registration was validated).
    pub fn export_contract(&self) -> Result<ExportedContract, ConfigError> {
        export_bundle(&self.inner.registry)
    }

    /// The validated capability catalog for the current contract.
    ///
    /// # Errors
    ///
    /// The contract or catalog does not validate (a bug).
    pub fn export_catalog(&self) -> Result<ExportedCatalog, ConfigError> {
        let contract = self.export_contract()?;
        export_catalog(&self.inner.registry, &contract)
    }

    /// Handles one request to the browser routes (mount it on `{base_path}/*`). Never fails.
    pub async fn handle(
        &self,
        request: http::Request<Bytes>,
        resolver: &impl ResolveContext<H>,
    ) -> http::Response<Bytes> {
        let response = handle_streaming(&self.inner, &request, resolver).await;
        let (parts, body) = response.into_parts();
        http::Response::from_parts(parts, body.collect().await)
    }

    /// [`EachformServer::handle`] with the Studio relay's event streams streamed (a turn's
    /// Server-Sent Events arrive as they happen; `handle` buffers them until the turn ends).
    /// The body is a `hyper::body::Body`. Never fails.
    pub async fn handle_streaming(
        &self,
        request: http::Request<Bytes>,
        resolver: &impl ResolveContext<H>,
    ) -> http::Response<EachformBody> {
        handle_streaming(&self.inner, &request, resolver).await
    }

    /// Handles one request to the slot route only. Never fails.
    pub async fn handle_slot_request(
        &self,
        request: http::Request<Bytes>,
        resolver: &impl ResolveContext<H>,
    ) -> http::Response<Bytes> {
        handle_slot_request(&self.inner, &request, resolver).await
    }

    /// One page by path or slug for the signed-in actor (`None`: signed out), for a
    /// server-rendered route. `NotFound` covers no such page, a page this actor may not open and
    /// a page whose data could not be served: render the host's ordinary 404 for it.
    ///
    /// # Errors
    ///
    /// The surface is not registered (a host programming error, not tenant state).
    pub async fn resolve_page(
        &self,
        resolved: Option<&Resolved<H>>,
        lookup: &PageLookup,
    ) -> Result<PageResult, ConfigError>
    where
        H: Sync,
    {
        resolve_page(&self.inner, resolved, lookup).await
    }

    /// The navigation entries the signed-in actor may see (each authorized with `navigate`), on
    /// one surface or every surface with navigation. An outage lists nothing.
    pub async fn list_navigation(
        &self,
        resolved: Option<&Resolved<H>>,
        surface: Option<&str>,
    ) -> Vec<NavigationItem>
    where
        H: Sync,
    {
        list_navigation(&self.inner, resolved, surface).await
    }

    /// A replaceable region for the signed-in actor: the tenant's layout, or the host's default
    /// blocks for anything but a clean replacement.
    ///
    /// # Errors
    ///
    /// The region is not registered.
    pub async fn resolve_region(
        &self,
        resolved: Option<&Resolved<H>>,
        region: &str,
        context: &serde_json::Map<String, Value>,
    ) -> Result<RegionResolution, ConfigError>
    where
        H: Sync,
    {
        resolve_region(&self.inner, resolved, region, context).await
    }

    /// The menu for the signed-in actor: the host's links it would show this person, arranged
    /// by the tenant's profile. `menu` may be left out when exactly one is registered;
    /// `preview` adds what the arrangement started from.
    ///
    /// # Errors
    ///
    /// The menu is not registered.
    pub async fn resolve_navigation(
        &self,
        resolved: Option<&Resolved<H>>,
        menu: Option<&str>,
        preview: bool,
    ) -> Result<NavigationMenu, ConfigError>
    where
        H: Sync,
    {
        resolve_navigation(&self.inner, resolved, menu, preview).await
    }

    /// Evaluates the guards installed for `hook` against a host-built input snapshot. Call it
    /// inside the authoritative mutation, after the host's own checks, before commit. Never
    /// errors: only [`GuardDecision::is_allowed`] lets the operation proceed.
    pub async fn evaluate_guard(
        &self,
        hook: &str,
        input: &Value,
        context: &TrustedContext,
        call: GuardCall<'_>,
    ) -> GuardDecision {
        evaluate_guard(&self.inner, hook, input, context, call).await
    }

    /// Like [`EachformServer::evaluate_guard`], but an error unless allowed.
    ///
    /// # Errors
    ///
    /// [`GuardBlocked`] for a denial (422) or when no valid decision exists (503).
    pub async fn assert_allowed(
        &self,
        hook: &str,
        input: &Value,
        context: &TrustedContext,
        call: GuardCall<'_>,
    ) -> Result<GuardDecision, GuardBlocked> {
        let decision = self.evaluate_guard(hook, input, context, call).await;
        if decision.is_allowed() {
            return Ok(decision);
        }
        let registered = self.inner.registry.hook(hook);
        let code = match (decision.outcome(), registered) {
            ("denied", Some(hook)) => hook.denied_code.clone(),
            ("denied", None) => "guard_denied".to_owned(),
            (_, Some(hook)) => hook.unavailable_code.clone(),
            (_, None) => "guard_unavailable".to_owned(),
        };
        Err(GuardBlocked {
            hook: hook.to_owned(),
            code,
            decision: Box::new(decision),
        })
    }

    /// Probes the runtime (unsigned `GET /v1/health`, 1 s by default).
    pub async fn runtime_health(&self, timeout_ms: Option<u64>) -> RuntimeHealth {
        runtime_health(&self.inner, timeout_ms).await
    }

    /// Fetches and verifies the installation index now; `None` without one configured.
    pub async fn refresh_installation_index(&self) -> Option<IndexRefresh> {
        match &self.inner.index {
            Some(index) => Some(index.refresh().await),
            None => None,
        }
    }

    /// The installation index cache's state; `None` without one configured.
    #[must_use]
    pub fn installation_index_status(&self) -> Option<InstallationIndexStatus> {
        self.inner.index.as_ref().map(|index| index.status())
    }

    /// Refreshes the installation index now and then every `refresh_interval_ms` (none when 0)
    /// on the current Tokio runtime; abort the handle to stop. `None` without an index or
    /// outside a Tokio runtime.
    #[must_use]
    pub fn spawn_installation_index_refresh(&self) -> Option<tokio::task::JoinHandle<()>> {
        let index = Arc::clone(self.inner.index.as_ref()?);
        let clock = Arc::clone(&self.inner.clock);
        let handle = tokio::runtime::Handle::try_current().ok()?;
        Some(handle.spawn(async move {
            let _first = index.refresh().await;
            let interval = index.refresh_interval_ms;
            if interval == 0 {
                return;
            }
            loop {
                let next = clock.deadline_ms() + interval;
                clock.sleep_until(next).await;
                let _ignored = index.refresh().await;
            }
        }))
    }
}
