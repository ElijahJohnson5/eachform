//! Feature manifest.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::WireDocument;
use crate::documents::Document;

/// Canonical feature bundle manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeatureManifest {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Feature ID.
    pub id: String,
    /// Feature semver.
    pub version: String,
    /// Semantic description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Required host primitives.
    pub requires: FeatureRequirements,
    /// Requested permissions.
    pub permissions: Vec<String>,
    /// UI tree per slot.
    pub ui: BTreeMap<String, FileRef>,
    /// Guard module per hook.
    pub logic: BTreeMap<String, FileRef>,
    /// Pages by page id (omitted on the wire when empty).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub pages: BTreeMap<String, FeaturePage>,
    /// Storage collection schemas.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage: Option<FileRef>,
    /// Acceptance fixtures.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tests: Option<FileRef>,
}

impl WireDocument for FeatureManifest {
    const DOCUMENT: Document = Document::FeatureManifest;
}

/// Semver ranges per required primitive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeatureRequirements {
    /// Slots.
    pub slots: BTreeMap<String, String>,
    /// Resources.
    pub resources: BTreeMap<String, String>,
    /// Actions.
    pub actions: BTreeMap<String, String>,
    /// Hooks.
    pub hooks: BTreeMap<String, String>,
    /// Components.
    pub components: BTreeMap<String, String>,
    /// Page surfaces (omitted on the wire when empty).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub page_surfaces: BTreeMap<String, String>,
}

/// One page of a feature.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeaturePage {
    /// Page surface (a key of the contract's `pageSurfaces` and of `requires.pageSurfaces`).
    pub surface: String,
    /// URL segment in the host's page namespace.
    pub slug: String,
    /// Page heading.
    pub title: String,
    /// Navigation entry, if the page appears in the host's navigation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub navigation: Option<NavigationEntry>,
    /// Roles the page is meant for (narrows only; never grants).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<PageAudience>,
    /// The page this page belongs under, by page id (ADR-0039).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    /// The page's UI tree file.
    pub ui: FileRef,
}

/// How a page appears in the host's navigation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigationEntry {
    /// Link label.
    pub label: String,
    /// Ascending order (ties by feature id, then page id).
    pub order: u32,
}

/// Roles a page is meant for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageAudience {
    /// Host role names.
    pub roles: Vec<String>,
}

/// Digest-pinned file in a feature bundle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileRef {
    /// Bundle-relative path.
    pub path: String,
    /// `sha256:` digest of the file.
    pub digest: String,
}
