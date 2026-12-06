//! Pages and navigation (runtime private API and same-origin route).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::WireDocument;
use super::guards::HostContext;
use super::manifest::{NavigationEntry, PageAudience};
use super::slots::{ResolvedPanel, SlotPanel};
use crate::documents::Document;

/// Navigation entries request (host SDK → runtime).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigationRequest {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Page surface name.
    pub surface: String,
    /// Page surface contract version.
    pub surface_version: String,
    /// Trusted context from the host's verified session.
    pub context: HostContext,
}

impl WireDocument for NavigationRequest {
    const DOCUMENT: Document = Document::NavigationRequest;
}

/// Navigation entries of one page surface for one tenant (runtime → host SDK).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigationResolution {
    /// Pinned installation generation.
    pub generation: u64,
    /// W3C trace-id.
    pub trace_id: String,
    /// Entries, possibly none.
    pub entries: Vec<ResolvedNavigationEntry>,
}

impl WireDocument for NavigationResolution {
    const DOCUMENT: Document = Document::NavigationResolution;
}

/// One installed page with a navigation entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedNavigationEntry {
    /// Feature ID.
    pub feature: String,
    /// Page ID within the feature.
    pub page: String,
    /// URL segment.
    pub slug: String,
    /// Page heading.
    pub title: String,
    /// Label and order.
    pub navigation: NavigationEntry,
    /// Roles the page is meant for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<PageAudience>,
}

/// Page resolution request (host SDK → runtime).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageRequest {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Page surface name.
    pub surface: String,
    /// Page surface contract version.
    pub surface_version: String,
    /// Page slug.
    pub slug: String,
    /// Trusted context from the host's verified session.
    pub context: HostContext,
    /// Route context hint; validate it against the surface's context schema.
    pub page_context: Map<String, Value>,
}

impl WireDocument for PageRequest {
    const DOCUMENT: Document = Document::PageRequest;
}

/// The page installed for one tenant under one slug (runtime → host SDK).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageResolution {
    /// Pinned installation generation.
    pub generation: u64,
    /// W3C trace-id.
    pub trace_id: String,
    /// The page, or `None` (absent on the wire) when there is none to serve.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<ResolvedPage>,
}

impl WireDocument for PageResolution {
    const DOCUMENT: Document = Document::PageResolution;
}

/// A resolved page: its metadata and its panel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedPage {
    /// URL segment.
    pub slug: String,
    /// Page heading.
    pub title: String,
    /// The pages above this one, top first (ADR-0039).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trail: Option<Vec<PageTrailItem>>,
    /// The parent slug of each page of the feature on the surface that has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parents: Option<BTreeMap<String, String>>,
    /// Navigation entry, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub navigation: Option<NavigationEntry>,
    /// Roles the page is meant for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<PageAudience>,
    /// The page's panel (`panel_id` is the page id).
    pub panel: ResolvedPanel,
}

/// Same-origin page route response (host SDK → browser).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageResponse {
    /// The page to render.
    pub page: PageView,
}

impl WireDocument for PageResponse {
    const DOCUMENT: Document = Document::PageResponse;
}

/// A page with resolved data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageView {
    /// URL segment.
    pub slug: String,
    /// Page heading.
    pub title: String,
    /// The pages above this one, top first (ADR-0039).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trail: Option<Vec<PageTrailItem>>,
    /// The parent slug of each page of the feature on the surface that has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parents: Option<BTreeMap<String, String>>,
    /// The panel with resolved data.
    pub panel: SlotPanel,
}

/// One page above a page (ADR-0039): its slug and title, for breadcrumbs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageTrailItem {
    /// URL segment.
    pub slug: String,
    /// Page heading.
    pub title: String,
    /// The route-context fields the page reads, carried by a breadcrumb link to it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<Vec<String>>,
}
