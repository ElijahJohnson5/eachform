//! The server builder: collects settings and registrations, then checks them all at once in
//! [`EachformServerBuilder::build`].

use std::sync::Arc;

use crate::effects::{Clock, Ids, RandomIds, SystemClock};
use crate::error::ConfigError;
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
use crate::submit_audit::{AuditSink, SubmitAuditSink};

enum Registration<H> {
    Resource(String, ResourceOptions<H>),
    Action(String, ActionOptions),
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
        }
    }
}

/// `scheme://host[:port]` exactly, as browsers send `Origin`.
fn is_origin(origin: &str) -> bool {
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

    /// Registers an action (contract only in this SDK version).
    #[must_use]
    pub fn action(mut self, name: impl Into<String>, options: ActionOptions) -> Self {
        self.registrations
            .push(Registration::Action(name.into(), options));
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
        let clock = self.clock.unwrap_or_else(|| Arc::new(SystemClock::new()));
        let ids = self.ids.unwrap_or_else(|| Arc::new(RandomIds));
        let runtime = match &self.runtime {
            Some(config) => Some(Arc::new(resolve_runtime(config, self.transport)?)),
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
                Registration::Action(name, options) => {
                    register_action(&mut registry, &name, options)?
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
        let storage = self.storage.map(|adapter| {
            StorageService::new(adapter, &self.app_id, &self.environment, Arc::clone(&clock))
        });
        Ok(EachformServer {
            inner: Arc::new(Inner {
                app_id: self.app_id,
                environment: self.environment,
                registry,
                runtime,
                index,
                clock,
                ids,
                allowed_origins: self.allowed_origins,
                base_path: self.base_path,
                storage,
                audit: self.audit,
            }),
        })
    }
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
