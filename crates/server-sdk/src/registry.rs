//! What the server holds after registration: validated, compiled and immutable. Every list keeps
//! registration order (the TS SDK's `Map` order), which the catalog's entry order follows.

use std::sync::Arc;

use crate::actions::ActionRunner;
use crate::authorize::{AccessAuthorizer, PageAuthorizer, RecordAuthorizer};
use crate::options::{CatalogOptions, NavEntry, NavPages, PageNavigation, WritableAnchor};
use crate::resource::ResourceHandler;
use crate::schema::CompiledSchema;

pub(crate) struct RegisteredResource<H> {
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) description: String,
    pub(crate) input: CompiledSchema,
    pub(crate) output: CompiledSchema,
    pub(crate) permissions: Vec<String>,
    pub(crate) catalog: Option<CatalogOptions>,
    pub(crate) handler: Arc<dyn ResourceHandler<H>>,
}

impl<H> std::fmt::Debug for RegisteredResource<H> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RegisteredResource")
            .field("name", &self.name)
            .field("version", &self.version)
            .finish_non_exhaustive()
    }
}

pub(crate) struct RegisteredAction<H> {
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) description: String,
    pub(crate) input: CompiledSchema,
    pub(crate) output: CompiledSchema,
    pub(crate) permissions: Vec<String>,
    pub(crate) catalog: Option<CatalogOptions>,
    /// The host's handler; `None` for a contract-only registration (calls are unavailable).
    pub(crate) runner: Option<ActionRunner<H>>,
}

impl<H> std::fmt::Debug for RegisteredAction<H> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RegisteredAction")
            .field("name", &self.name)
            .field("version", &self.version)
            .finish_non_exhaustive()
    }
}

#[derive(Debug)]
pub(crate) struct RegisteredHook {
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) description: String,
    pub(crate) input: CompiledSchema,
    pub(crate) deadline_ms: u64,
    pub(crate) denied_code: String,
    pub(crate) unavailable_code: String,
    pub(crate) catalog: Option<CatalogOptions>,
}

/// `Debug` naming the struct only (the host type and rules have none to show).
macro_rules! opaque_debug {
    ($($name:ident),*) => {$(
        impl<H> std::fmt::Debug for $name<H> {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.debug_struct(stringify!($name)).finish_non_exhaustive()
            }
        }
    )*};
}

opaque_debug!(
    RegisteredAccessClass,
    RegisteredRecords,
    RegisteredRegion,
    RegisteredSlot,
    RegisteredPageSurface
);

pub(crate) struct RegisteredAccessClass<H> {
    pub(crate) name: String,
    pub(crate) description: String,
    pub(crate) entity: String,
    pub(crate) context: Option<String>,
    /// Registration order.
    pub(crate) operations: Vec<String>,
    /// Operation → roles, registration order.
    pub(crate) roles: Vec<(String, Vec<String>)>,
    pub(crate) writable: Option<WritableAnchor>,
    pub(crate) authorize: Option<Arc<dyn AccessAuthorizer<H>>>,
}

impl<H> Clone for RegisteredAccessClass<H> {
    fn clone(&self) -> Self {
        Self {
            name: self.name.clone(),
            description: self.description.clone(),
            entity: self.entity.clone(),
            context: self.context.clone(),
            operations: self.operations.clone(),
            roles: self.roles.clone(),
            writable: self.writable.clone(),
            authorize: self.authorize.clone(),
        }
    }
}

/// A slot's records option: `None` collections allow every pair (feature, collection).
pub(crate) struct RegisteredRecords<H> {
    pub(crate) collections: Option<Vec<(String, String)>>,
    pub(crate) authorize: Option<Arc<dyn RecordAuthorizer<H>>>,
}

pub(crate) struct RegisteredRegion<H> {
    pub(crate) blocks: Vec<String>,
    pub(crate) label: String,
    /// The region's own access classes (its storage surface).
    pub(crate) access_classes: Vec<RegisteredAccessClass<H>>,
    pub(crate) timeout_ms: u64,
}

#[derive(Debug)]
pub(crate) struct RegisteredMenu {
    pub(crate) entries: Vec<NavEntry>,
    pub(crate) pages: Option<NavPages>,
    pub(crate) label: String,
    pub(crate) timeout_ms: u64,
}

pub(crate) struct RegisteredSlot<H> {
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) description: String,
    pub(crate) context: CompiledSchema,
    pub(crate) permissions: Vec<String>,
    pub(crate) resources: Vec<String>,
    pub(crate) actions: Vec<String>,
    pub(crate) records: Option<RegisteredRecords<H>>,
    pub(crate) access_classes: Vec<RegisteredAccessClass<H>>,
    pub(crate) catalog: Option<CatalogOptions>,
    pub(crate) region: Option<RegisteredRegion<H>>,
    pub(crate) menu: Option<RegisteredMenu>,
}

pub(crate) struct RegisteredPageSurface<H> {
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) description: String,
    pub(crate) context: CompiledSchema,
    pub(crate) permissions: Vec<String>,
    pub(crate) resources: Vec<String>,
    pub(crate) actions: Vec<String>,
    pub(crate) records: Option<RegisteredRecords<H>>,
    pub(crate) record_context: Option<String>,
    pub(crate) access_classes: Vec<RegisteredAccessClass<H>>,
    pub(crate) navigation: Option<PageNavigation>,
    pub(crate) catalog: Option<CatalogOptions>,
    pub(crate) authorize: Option<Arc<dyn PageAuthorizer<H>>>,
}

#[derive(Debug)]
pub(crate) struct RegisteredComponent {
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) description: String,
    pub(crate) label: Option<String>,
    pub(crate) props: CompiledSchema,
    pub(crate) catalog: Option<CatalogOptions>,
}

/// Every registration of one server.
pub(crate) struct Registry<H> {
    pub(crate) app_id: String,
    pub(crate) environment: String,
    pub(crate) permissions: Vec<(String, String)>,
    pub(crate) roles: Vec<(String, String)>,
    pub(crate) resources: Vec<RegisteredResource<H>>,
    pub(crate) actions: Vec<RegisteredAction<H>>,
    pub(crate) hooks: Vec<RegisteredHook>,
    pub(crate) slots: Vec<RegisteredSlot<H>>,
    pub(crate) components: Vec<RegisteredComponent>,
    pub(crate) page_surfaces: Vec<RegisteredPageSurface<H>>,
}

impl<H> std::fmt::Debug for Registry<H> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Registry")
            .field("app_id", &self.app_id)
            .field("environment", &self.environment)
            .finish_non_exhaustive()
    }
}

impl<H> Registry<H> {
    pub(crate) fn new(app_id: String, environment: String) -> Self {
        Self {
            app_id,
            environment,
            permissions: Vec::new(),
            roles: Vec::new(),
            resources: Vec::new(),
            actions: Vec::new(),
            hooks: Vec::new(),
            slots: Vec::new(),
            components: Vec::new(),
            page_surfaces: Vec::new(),
        }
    }

    pub(crate) fn resource(&self, name: &str) -> Option<&RegisteredResource<H>> {
        self.resources.iter().find(|r| r.name == name)
    }

    pub(crate) fn action(&self, name: &str) -> Option<&RegisteredAction<H>> {
        self.actions.iter().find(|a| a.name == name)
    }

    pub(crate) fn hook(&self, name: &str) -> Option<&RegisteredHook> {
        self.hooks.iter().find(|h| h.name == name)
    }

    pub(crate) fn slot(&self, name: &str) -> Option<&RegisteredSlot<H>> {
        self.slots.iter().find(|s| s.name == name)
    }

    pub(crate) fn component(&self, name: &str) -> Option<&RegisteredComponent> {
        self.components.iter().find(|c| c.name == name)
    }

    pub(crate) fn page_surface(&self, name: &str) -> Option<&RegisteredPageSurface<H>> {
        self.page_surfaces.iter().find(|s| s.name == name)
    }
}
