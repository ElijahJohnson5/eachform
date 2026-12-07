//! The server builder: collects settings and registrations, then checks them all at once in
//! [`EachformServerBuilder::build`].

use std::sync::Arc;

use crate::actions::idempotency::DEFAULT_MAX_ENTRIES_PER_TENANT;
use crate::actions::{ActionAuditSink, ActionRunner, ActionsState};
use crate::catalog::export_catalog;
use crate::contract::export_bundle;
use crate::effects::{Clock, Ids, RandomIds, SystemClock};
use crate::error::ConfigError;
use crate::guard_fleet::resolve_guard_fleet;
use crate::index::{IndexCache, InstallationIndexOptions};
use crate::options::{
    ActionOptions, ComponentOptions, HookOptions, NavigationOptions, PageSurfaceOptions,
    RegionOptions, ResourceOptions, SlotOptions,
};
use crate::register::{
    SlotExtras, check_declared_roles, register_action, register_component, register_hook,
    register_resource, register_slot, validate_bundle,
};
use crate::register_surfaces::{
    register_block, register_navigation, register_page_surface, register_region,
};
use crate::registry::Registry;
use crate::runtime::{RuntimeConfig, Transport, resolve_runtime};
use crate::server::{DEFAULT_BASE_PATH, EachformServer, Inner};
use crate::storage::{StorageAdapter, StorageService};
use crate::studio::{StudioOptions, StudioRelay};
use crate::submit_audit::{AuditSink, SubmitAuditSink};
use crate::warm_up::spawn_warm_up;

enum Registration<H> {
    Resource(String, ResourceOptions<H>),
    Action(String, ActionOptions, Option<ActionRunner<H>>),
    Hook(String, HookOptions),
    Slot(String, SlotOptions<H>),
    PageSurface(String, PageSurfaceOptions<H>),
    Block(String, ComponentOptions),
    Region(String, RegionOptions<H>),
    Navigation(String, NavigationOptions),
}

/// Collects settings and registrations; [`EachformServerBuilder::build`] checks them all, in
/// the order the TS SDK does: settings, permissions and roles, components, then every
/// registration in call order (register resources and actions before the slots that list
/// them).
pub struct EachformServerBuilder<H> {
    app_id: String,
    environment: String,
    permissions: Vec<(String, String)>,
    roles: Vec<(String, String)>,
    components: Vec<(String, ComponentOptions)>,
    registrations: Vec<Registration<H>>,
    runtime: Option<RuntimeConfig>,
    transport: Option<Arc<dyn Transport>>,
    index: Option<InstallationIndexOptions>,
    clock: Option<Arc<dyn Clock>>,
    ids: Option<Arc<dyn Ids>>,
    allowed_origins: Option<Vec<String>>,
    base_path: String,
    storage: Option<Arc<dyn StorageAdapter>>,
    audit: Option<AuditSink>,
    action_audit: Option<Arc<dyn ActionAuditSink>>,
    max_action_results: u64,
    fleet: Vec<(String, RuntimeConfig)>,
    warm_up: bool,
    studio: Option<StudioOptions>,
}

impl<H> std::fmt::Debug for EachformServerBuilder<H> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EachformServerBuilder")
            .field("app_id", &self.app_id)
            .field("environment", &self.environment)
            .finish_non_exhaustive()
    }
}

impl<H> EachformServerBuilder<H> {
    pub(crate) fn new(app_id: String, environment: String) -> Self {
        Self {
            app_id,
            environment,
            permissions: Vec::new(),
            roles: Vec::new(),
            components: Vec::new(),
            registrations: Vec::new(),
            runtime: None,
            transport: None,
            index: None,
            clock: None,
            ids: None,
            allowed_origins: None,
            base_path: DEFAULT_BASE_PATH.to_owned(),
            storage: None,
            audit: None,
            action_audit: None,
            max_action_results: DEFAULT_MAX_ENTRIES_PER_TENANT,
            fleet: Vec::new(),
            warm_up: false,
            studio: None,
        }
    }
}

/// `Number.MAX_SAFE_INTEGER`: counts stay exact in every SDK.
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// `scheme://host[:port]` exactly, as browsers send `Origin`.
pub(crate) fn is_origin(origin: &str) -> bool {
    let Some(rest) = origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://"))
    else {
        return false;
    };
    !rest.is_empty()
        && rest == rest.to_ascii_lowercase()
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-.:[]".contains(&b))
}

/// `^(/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$` without `.` or `..` segments.
fn is_base_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix('/') else {
        return false;
    };
    rest.split('/').all(|segment| {
        let mut bytes = segment.bytes();
        bytes
            .next()
            .is_some_and(|b| b.is_ascii_alphanumeric() || b"_~-".contains(&b))
            && bytes.all(|b| b.is_ascii_alphanumeric() || b"._~-".contains(&b))
    })
}

impl<H: Send + Sync + 'static> EachformServerBuilder<H> {
    /// Declares a permission a registration may require.
    #[must_use]
    pub fn permission(mut self, name: impl Into<String>, description: impl Into<String>) -> Self {
        self.permissions.push((name.into(), description.into()));
        self
    }

    /// Declares an actor role for authoring (catalog only; never in the contract).
    #[must_use]
    pub fn role(mut self, name: impl Into<String>, description: impl Into<String>) -> Self {
        self.roles.push((name.into(), description.into()));
        self
    }

    /// Registers a host component a feature's tree may place.
    #[must_use]
    pub fn component(mut self, name: impl Into<String>, options: ComponentOptions) -> Self {
        self.components.push((name.into(), options));
        self
    }

    /// Registers a resource.
    #[must_use]
    pub fn resource(mut self, name: impl Into<String>, options: ResourceOptions<H>) -> Self {
        self.registrations
            .push(Registration::Resource(name.into(), options));
        self
    }

    /// Registers an action's contract only: it is in the contract and catalog, and every call
    /// answers `action_unavailable`. [`EachformServerBuilder::action_with`] makes it callable.
    #[must_use]
    pub fn action(mut self, name: impl Into<String>, options: ActionOptions) -> Self {
        self.registrations
            .push(Registration::Action(name.into(), options, None));
        self
    }

    /// Registers an action with the host's handler: callable from panels (buttons, a form's
    /// `thenAction`, action steps) and host code ([`EachformServer::invoke`]). Calls need
    /// feature storage (idempotency) and [`EachformServerBuilder::on_audit`].
    #[must_use]
    pub fn action_with(
        mut self,
        name: impl Into<String>,
        options: ActionOptions,
        runner: ActionRunner<H>,
    ) -> Self {
        self.registrations
            .push(Registration::Action(name.into(), options, Some(runner)));
        self
    }

    /// Where every action call is audited (protocol `action-audit-event`). Without it, actions
    /// fail closed (`action_unavailable`).
    #[must_use]
    pub fn on_audit(mut self, sink: impl ActionAuditSink + 'static) -> Self {
        self.action_audit = Some(Arc::new(sink));
        self
    }

    /// Adds a guard fleet member (ADR-0021): a runtime a guard may be evaluated on by name
    /// ([`crate::GuardCall::member`]) and asked for attestations. See [`guard_fleet_from_env`].
    ///
    /// [`guard_fleet_from_env`]: crate::guard_fleet_from_env
    #[must_use]
    pub fn guard_fleet(mut self, member: impl Into<String>, config: RuntimeConfig) -> Self {
        self.fleet.push((member.into(), config));
        self
    }

    /// Probes the runtime once at build (an unsigned `GET /v1/health`, on the current Tokio
    /// runtime) and logs whether it is reachable. Off by default; guards never wait for it.
    #[must_use]
    pub const fn warm_up(mut self, warm_up: bool) -> Self {
        self.warm_up = warm_up;
        self
    }

    /// Most stored action results per tenant (default 100,000): past it a call answers
    /// `action_quota_exceeded` until expired results are swept.
    #[must_use]
    pub const fn max_action_results_per_tenant(mut self, max: u64) -> Self {
        self.max_action_results = max;
        self
    }

    /// Registers a guard hook.
    #[must_use]
    pub fn hook(mut self, name: impl Into<String>, options: HookOptions) -> Self {
        self.registrations
            .push(Registration::Hook(name.into(), options));
        self
    }

    /// Registers a slot.
    #[must_use]
    pub fn slot(mut self, name: impl Into<String>, options: SlotOptions<H>) -> Self {
        self.registrations
            .push(Registration::Slot(name.into(), options));
        self
    }

    /// Registers a page surface: its pages are served by the pages route, `resolve_page` and
    /// `list_navigation`.
    #[must_use]
    pub fn page_surface(mut self, name: impl Into<String>, options: PageSurfaceOptions<H>) -> Self {
        self.registrations
            .push(Registration::PageSurface(name.into(), options));
        self
    }

    /// Registers a block: a labelled component a region may place.
    #[must_use]
    pub fn block(mut self, name: impl Into<String>, options: ComponentOptions) -> Self {
        self.registrations
            .push(Registration::Block(name.into(), options));
        self
    }

    /// Registers a replaceable region (a slot with blocks).
    #[must_use]
    pub fn region(mut self, name: impl Into<String>, options: RegionOptions<H>) -> Self {
        self.registrations
            .push(Registration::Region(name.into(), options));
        self
    }

    /// Registers a host menu (a slot with entries).
    #[must_use]
    pub fn navigation(mut self, name: impl Into<String>, options: NavigationOptions) -> Self {
        self.registrations
            .push(Registration::Navigation(name.into(), options));
        self
    }

    /// Where the runtime is and the key it knows this SDK by.
    #[must_use]
    pub fn runtime(mut self, config: RuntimeConfig) -> Self {
        self.runtime = Some(config);
        self
    }

    /// Replaces the default hyper transport.
    #[must_use]
    pub fn transport(mut self, transport: Arc<dyn Transport>) -> Self {
        self.transport = Some(transport);
        self
    }

    /// Enables the outage bypass (needs a runtime).
    #[must_use]
    pub fn installation_index(mut self, options: InstallationIndexOptions) -> Self {
        self.index = Some(options);
        self
    }

    /// Replaces the system clock.
    #[must_use]
    pub fn clock(mut self, clock: Arc<dyn Clock>) -> Self {
        self.clock = Some(clock);
        self
    }

    /// Replaces the CSPRNG id source.
    #[must_use]
    pub fn ids(mut self, ids: Arc<dyn Ids>) -> Self {
        self.ids = Some(ids);
        self
    }

    /// The exact origins the browser routes accept in `Origin` (scheme, host, optional port).
    /// Without them, every browser request that carries an `Origin` is refused.
    #[must_use]
    pub fn allowed_origins(mut self, origins: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.allowed_origins = Some(origins.into_iter().map(Into::into).collect());
        self
    }

    /// The path the browser routes are mounted under (default `/api/eachform`).
    #[must_use]
    pub fn base_path(mut self, path: impl Into<String>) -> Self {
        self.base_path = path.into();
        self
    }

    /// Feature storage (ADR-0011): records for panels, pages and forms. Without it, panels that
    /// use records are left out and their forms answer `unavailable`.
    #[must_use]
    pub fn storage(mut self, adapter: Arc<dyn StorageAdapter>) -> Self {
        self.storage = Some(adapter);
        self
    }

    /// Where submit outcomes (written, replayed, refused) are recorded.
    #[must_use]
    pub fn on_submit_audit(mut self, sink: impl SubmitAuditSink + 'static) -> Self {
        self.audit = Some(Arc::new(sink));
        self
    }

    /// Turns on the Studio relay under `{base_path}/studio/...` (see [`StudioOptions`]).
    #[must_use]
    pub fn studio(mut self, options: StudioOptions) -> Self {
        self.studio = Some(options);
        self
    }

    /// Checks every setting and registration and builds the server.
    ///
    /// # Errors
    ///
    /// The first invalid setting or registration.
    pub fn build(self) -> Result<EachformServer<H>, ConfigError> {
        if let Some(origins) = &self.allowed_origins {
            if origins.is_empty() {
                return Err(ConfigError::new(
                    "allowed_origins must be a non-empty list of origins",
                ));
            }
            if let Some(bad) = origins.iter().find(|origin| !is_origin(origin)) {
                return Err(ConfigError::new(format!(
                    "allowed_origins: {bad} is not an origin like https://app.example.com"
                )));
            }
        }
        if !is_base_path(&self.base_path) {
            return Err(ConfigError::new(format!(
                "basePath must be an absolute path such as {DEFAULT_BASE_PATH}"
            )));
        }
        if !(1..=MAX_SAFE_INTEGER).contains(&self.max_action_results) {
            return Err(ConfigError::new(
                "max_action_results_per_tenant must be a positive safe integer",
            ));
        }
        let clock = self.clock.unwrap_or_else(|| Arc::new(SystemClock::new()));
        let ids = self.ids.unwrap_or_else(|| Arc::new(RandomIds));
        let runtime = match &self.runtime {
            Some(config) => Some(Arc::new(resolve_runtime(config, self.transport.clone())?)),
            None => None,
        };
        let index = match (self.index, &runtime) {
            (None, _) => None,
            (Some(_), None) => {
                return Err(ConfigError::new("installation_index needs a runtime"));
            }
            (Some(options), Some(runtime)) => Some(Arc::new(IndexCache::new(
                (&self.app_id, &self.environment),
                options,
                Arc::clone(runtime),
                Arc::clone(&clock),
                Arc::clone(&ids),
            )?)),
        };
        check_declared_roles(&self.roles)?;
        let mut registry = Registry::new(self.app_id.clone(), self.environment.clone());
        registry.permissions = self.permissions;
        registry.roles = self.roles;
        // Validates app id, environment and the permission catalog before any registration.
        validate_bundle(&registry, "EachformServer")?;
        for (name, options) in &self.components {
            register_component(&mut registry, name, options)?;
        }
        for registration in self.registrations {
            match registration {
                Registration::Resource(name, options) => {
                    register_resource(&mut registry, &name, options)?
                }
                Registration::Action(name, options, runner) => {
                    register_action(&mut registry, &name, options, runner)?;
                }
                Registration::Hook(name, options) => register_hook(&mut registry, &name, options)?,
                Registration::Slot(name, options) => {
                    register_slot(&mut registry, &name, &options, SlotExtras::default())?;
                }
                Registration::PageSurface(name, options) => {
                    register_page_surface(&mut registry, &name, &options)?;
                }
                Registration::Block(name, options) => {
                    register_block(&mut registry, &name, &options)?
                }
                Registration::Region(name, options) => {
                    register_region(&mut registry, &name, &options)?
                }
                Registration::Navigation(name, options) => {
                    register_navigation(&mut registry, &name, &options)?;
                }
            }
        }
        let fleet = resolve_guard_fleet(self.fleet, self.transport.as_ref())?;
        if self.warm_up
            && let Some(runtime) = &runtime
        {
            spawn_warm_up(runtime, &clock, &ids);
        }
        let studio = match self.studio {
            Some(options) => Some(Arc::new(studio_relay(&registry, options, &clock, &ids)?)),
            None => None,
        };
        let storage = self.storage.map(|adapter| {
            StorageService::new(adapter, &self.app_id, &self.environment, Arc::clone(&clock))
        });
        Ok(EachformServer {
            inner: Arc::new(Inner {
                app_id: self.app_id,
                environment: self.environment,
                registry,
                runtime,
                fleet,
                index,
                clock,
                ids,
                allowed_origins: self.allowed_origins,
                base_path: self.base_path,
                storage,
                audit: self.audit,
                actions: ActionsState::new(self.action_audit, self.max_action_results),
                studio,
            }),
        })
    }
}

/// The Studio relay, pinned to this server's contract and catalog.
fn studio_relay<H>(
    registry: &Registry<H>,
    options: StudioOptions,
    clock: &Arc<dyn Clock>,
    ids: &Arc<dyn Ids>,
) -> Result<StudioRelay, ConfigError> {
    let contract = export_bundle(registry)?;
    let catalog = export_catalog(registry, &contract)?;
    let authorable = catalog.catalog["capabilities"]
        .as_object()
        .into_iter()
        .flat_map(|capabilities| capabilities.values())
        .filter(|entry| entry["kind"] == "resource" && entry["authorable"] == true)
        .filter_map(|entry| entry["name"].as_str().map(str::to_owned))
        .collect();
    StudioRelay::new(
        options,
        (&contract.digest, &catalog.digest),
        authorable,
        Arc::clone(clock),
        Arc::clone(ids),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origins_and_base_paths() {
        assert!(is_origin("https://app.example.test"));
        assert!(is_origin("http://localhost:3000"));
        assert!(!is_origin("https://app.example.test/"));
        assert!(!is_origin("app.example.test"));
        assert!(is_base_path("/api/eachform"));
        assert!(!is_base_path("/api/../x"));
        assert!(!is_base_path("api"));
        assert!(!is_base_path("/api/"));
    }
}
