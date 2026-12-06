//! Host menus and menu profiles (ADR-0041): the contract's menu declaration, the catalog's view
//! of it, and the profile a tenant's feature installs into a menu slot (a ui-tree `menu` node and
//! a plan's `navigation` section share it).

use serde::{Deserialize, Serialize};

#[allow(
    clippy::trivially_copy_pass_by_ref,
    reason = "serde's skip_serializing_if passes a reference"
)]
const fn is_false(value: &bool) -> bool {
    !*value
}

/// A slot that is a host menu (contract `slots.<name>.menu`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MenuDefinition {
    /// The host's entries, in the order of its default menu.
    pub entries: Vec<MenuEntryDefinition>,
    /// The page surface whose feature pages the menu lists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pages: Option<String>,
}

/// One host entry of a menu.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MenuEntryDefinition {
    /// Stable id.
    pub id: String,
    /// The label the host shows.
    pub label: String,
    /// A tenant's profile cannot move, rename or hide it (omitted when false).
    #[serde(default, skip_serializing_if = "is_false")]
    pub reserved: bool,
}

impl MenuDefinition {
    /// The entry with `id`, if the menu declares it.
    #[must_use]
    pub fn entry(&self, id: &str) -> Option<&MenuEntryDefinition> {
        self.entries.iter().find(|entry| entry.id == id)
    }
}

/// The catalog's view of a menu (capability `menu`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogMenu {
    /// Entries in the host's default order.
    pub entries: Vec<CatalogMenuEntry>,
    /// The page surface whose pages it lists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pages: Option<String>,
}

/// One entry of a catalog menu.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogMenuEntry {
    /// Stable id.
    pub id: String,
    /// The label people read.
    pub label: String,
    /// Whether a profile cannot change it.
    pub reserved: bool,
    /// Roles the host declares see it (declared, never a grant).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roles: Option<Vec<String>>,
}

/// What a profile names: a host entry or a feature page.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum MenuRef {
    /// A host entry by id.
    Entry {
        /// Entry id.
        entry: String,
    },
    /// A feature page by slug.
    Page {
        /// Page slug.
        page: String,
    },
}

/// One link of a profile, with the label it shows instead of its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum MenuLink {
    /// A host entry.
    Entry {
        /// Entry id.
        entry: String,
        /// Its label in this menu.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },
    /// A feature page.
    Page {
        /// Page slug.
        page: String,
        /// Its label in this menu.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },
}

impl MenuLink {
    /// What the link names.
    #[must_use]
    pub fn reference(&self) -> MenuRef {
        match self {
            Self::Entry { entry, .. } => MenuRef::Entry {
                entry: entry.clone(),
            },
            Self::Page { page, .. } => MenuRef::Page { page: page.clone() },
        }
    }

    /// The label the profile gives it, if any.
    #[must_use]
    pub fn label(&self) -> Option<&str> {
        match self {
            Self::Entry { label, .. } | Self::Page { label, .. } => label.as_deref(),
        }
    }
}

/// A top-level item of a profile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum MenuItem {
    /// A named group of links.
    Group {
        /// The group's label.
        group: String,
        /// Its links in order.
        items: Vec<MenuLink>,
    },
    /// A link.
    Link(MenuLink),
}

/// A tenant's arrangement of a host menu.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MenuProfile {
    /// Top-level items in order.
    pub items: Vec<MenuItem>,
    /// Hidden links.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden: Option<Vec<MenuRef>>,
}

impl MenuProfile {
    /// Every link of `items`, groups flattened, in order.
    #[must_use]
    pub fn links(&self) -> Vec<&MenuLink> {
        self.items
            .iter()
            .flat_map(|item| match item {
                MenuItem::Link(link) => std::slice::from_ref(link).iter().collect::<Vec<_>>(),
                MenuItem::Group { items, .. } => items.iter().collect(),
            })
            .collect()
    }

    /// The hidden links.
    #[must_use]
    pub fn hidden(&self) -> &[MenuRef] {
        self.hidden.as_deref().unwrap_or_default()
    }
}
