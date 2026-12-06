//! What the server holds after registration: validated, compiled and immutable. Every list keeps
//! registration order (the TS SDK's `Map` order), which the catalog's entry order follows.

use std::sync::Arc;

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

#[derive(Debug)]
pub(crate) struct RegisteredAction {
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) description: String,
    pub(crate) input: CompiledSchema,
    pub(crate) output: CompiledSchema,
    pub(crate) permissions: Vec<String>,
    pub(crate) catalog: Option<CatalogOptions>,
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

#[derive(Debug, Clone)]
pub(crate) struct RegisteredAccessClass {
    pub(crate) name: String,
    pub(crate) description: String,
    pub(crate) entity: String,
    pub(crate) context: Option<String>,
    /// Registration order.
    pub(crate) operations: Vec<String>,
    /// Operation → roles, registration order.
    pub(crate) roles: Vec<(String, Vec<String>)>,
    pub(crate) writable: Option<WritableAnchor>,
}

/// A slot's records option: `None` collections allow every pair (feature, collection).
#[derive(Debug, Clone)]
pub(crate) struct RegisteredRecords {
    #[allow(dead_code)] // Read by the records path (DF-5).
    pub(crate) collections: Option<Vec<(String, String)>>,
}

#[derive(Debug)]
pub(crate) struct RegisteredRegion {
    pub(crate) blocks: Vec<String>,
    pub(crate) label: String,
    /// The region's own access classes (its storage surface).
    pub(crate) access_classes: Vec<RegisteredAccessClass>,
    #[allow(dead_code)] // Read by region resolution (DF-5).
    pub(crate) timeout_ms: u64,
}

#[derive(Debug)]
pub(crate) struct RegisteredMenu {
    pub(crate) entries: Vec<NavEntry>,
    pub(crate) pages: Option<NavPages>,
    pub(crate) label: String,
    #[allow(dead_code)] // Read by menu resolution (DF-5).
    pub(crate) timeout_ms: u64,
}

#[derive(Debug)]
pub(crate) struct RegisteredSlot {
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) description: String,
    pub(crate) context: CompiledSchema,
    pub(crate) permissions: Vec<String>,
    pub(crate) resources: Vec<String>,
    pub(crate) actions: Vec<String>,
    #[allow(dead_code)] // Read by the records path (DF-5).
    pub(crate) records: Option<RegisteredRecords>,
    pub(crate) access_classes: Vec<RegisteredAccessClass>,
    pub(crate) catalog: Option<CatalogOptions>,
    pub(crate) region: Option<RegisteredRegion>,
    pub(crate) menu: Option<RegisteredMenu>,
}

#[derive(Debug)]
pub(crate) struct RegisteredPageSurface {
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) description: String,
    pub(crate) context: CompiledSchema,
    pub(crate) permissions: Vec<String>,
    pub(crate) resources: Vec<String>,
    pub(crate) actions: Vec<String>,
    #[allow(dead_code)] // Read by the page routes (DF-5).
    pub(crate) records: Option<RegisteredRecords>,
    pub(crate) record_context: Option<String>,
    pub(crate) access_classes: Vec<RegisteredAccessClass>,
    pub(crate) navigation: Option<PageNavigation>,
    pub(crate) catalog: Option<CatalogOptions>,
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
    pub(crate) actions: Vec<RegisteredAction>,
    pub(crate) hooks: Vec<RegisteredHook>,
    pub(crate) slots: Vec<RegisteredSlot>,
    pub(crate) components: Vec<RegisteredComponent>,
    pub(crate) page_surfaces: Vec<RegisteredPageSurface>,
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

    pub(crate) fn action(&self, name: &str) -> Option<&RegisteredAction> {
        self.actions.iter().find(|a| a.name == name)
    }

    pub(crate) fn hook(&self, name: &str) -> Option<&RegisteredHook> {
        self.hooks.iter().find(|h| h.name == name)
    }

    pub(crate) fn slot(&self, name: &str) -> Option<&RegisteredSlot> {
        self.slots.iter().find(|s| s.name == name)
    }

    pub(crate) fn component(&self, name: &str) -> Option<&RegisteredComponent> {
        self.components.iter().find(|c| c.name == name)
    }

    pub(crate) fn page_surface(&self, name: &str) -> Option<&RegisteredPageSurface> {
        self.page_surfaces.iter().find(|s| s.name == name)
    }
}
