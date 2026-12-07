//! Eachform host SDK for Rust servers (`eachform-server`): the Rust counterpart of
//! `@eachform/server`, held to the same conformance suite (`protocol/fixtures/host-sdk`).
//!
//! - **Contract and catalog**: register resources, actions, hooks, slots, page surfaces,
//!   blocks, regions and menus with JSON Schemas; export the validated `contract-bundle` and
//!   `capability-catalog`, byte for byte the TS SDK's.
//! - **Slot route**: [`EachformServer::handle`] takes an `http::Request<Bytes>` and returns an
//!   `http::Response<Bytes>`, so any framework can mount it. Same-origin checks, a signed
//!   `resolve-slot` with the host's trusted context, then each panel's resources resolved by
//!   the host's own [`ResourceHandler`].
//! - **Pages, regions and menus**: feature pages with record panels, forms, board moves, step
//!   sequences and bounded aggregates over feature storage; regions and navigation.
//! - **Actions**: host actions with async `authorize`/`run` and a timeout, at most once per
//!   idempotency key, audited ([`EachformServer::invoke`], panel buttons, `thenAction`).
//! - **Guards**: [`EachformServer::evaluate_guard`] never errors and fails closed within the
//!   hook's deadline (at most 100 ms), cancellable; [`EachformServer::assert_allowed`] on top of
//!   it. Safe to call inside the host's own database transaction (see the README).
//! - **Guard fleet**: evaluation receipts and readiness attestations (ADR-0021).
//! - **Installation index**: the signed outage bypass (ADR-0026).
//!
//! Every runtime response is MAC-verified before it is parsed, and parsed strictly. The host
//! derives tenant and actor from its own session ([`ResolveContext`]); nothing in a browser
//! request names them. The SDK's effects (clock, ids, transport) are injectable.

mod actions;
mod aggregate;
mod authorize;
mod body;
mod browser;
mod builder;
mod cancel;
mod catalog;
mod catalog_checks;
mod catalog_storage;
mod context;
mod contract;
mod decision;
mod effects;
mod error;
mod guard;
mod guard_error;
mod guard_fleet;
mod handler;
mod health;
mod index;
mod json;
mod menus;
mod names;
mod navigation_page;
mod options;
mod page_move;
mod page_route;
mod page_submit;
mod pages;
mod panel_aggregates;
mod panel_boards;
mod panel_checks;
mod panel_records;
mod panels;
mod protocol_refs;
mod regions;
mod register;
mod register_access;
mod register_surfaces;
mod registry;
mod resource;
mod runtime;
mod schema;
mod sequence;
mod server;
mod server_actions;
mod server_fleet;
pub mod storage;
mod studio;
mod submit;
mod submit_actions;
mod submit_audit;
mod submit_values;
mod warm_up;

pub use actions::{
    ActionAuditSink, ActionCall, ActionError, ActionErrorCode, ActionHandler, ActionRunner,
    DEFAULT_ACTION_TIMEOUT_MS, Invocation, MAX_ACTION_TIMEOUT_MS, SweepReport,
};
pub use authorize::{
    AccessAuthorizer, AccessCall, PageAuthorizer, PageCall, PageOperation, RecordAccess,
    RecordAuthorizer, RecordCall,
};
pub use body::EachformBody;
pub use builder::EachformServerBuilder;
pub use cancel::Cancellation;
pub use catalog::{CATALOG_VERSION, ExportedCatalog};
pub use context::{Actor, ResolveContext, Resolved, TrustedContext, is_trace_id};
pub use contract::ExportedContract;
pub use decision::{GuardDecision, Outage, SdkUnavailableKind};
pub use effects::{BoxFuture, Clock, Ids, RandomIds, SystemClock};
pub use error::{ConfigError, HostError};
pub use guard::GuardCall;
pub use guard_error::GuardBlocked;
pub use guard_fleet::{
    GUARD_FLEET_ENV, GuardReceipt, ReadinessRequest, ReadinessResult, guard_fleet_from_env,
};
pub use health::RuntimeHealth;
pub use index::{IndexRefresh, InstallationIndexOptions, InstallationIndexStatus, LastRefresh};
pub use menus::{ArrangedItem, ArrangedLink, MenuDefaultReason, NavigationMenu};
pub use options::{
    AccessClassOptions, ActionOptions, Anchor, CatalogOptions, CatalogRelationship,
    ComponentOptions, GuardErrorCodes, HookOptions, NavEntry, NavPages, NavigationOptions,
    PageNavigation, PageSurfaceOptions, RegionOptions, ResourceOptions, SlotOptions, SlotRecords,
    WritableAnchor,
};
pub use pages::{NavigationItem, PageLookup, PageResult};
pub use protocol_refs::protocol_schema;
pub use regions::{RegionDefaultReason, RegionResolution};
pub use resource::{Authorization, ResourceCall, ResourceHandler};
pub use runtime::{
    HyperTransport, RuntimeConfig, Transport, TransportError, TransportRequest, TransportResponse,
};
pub use server::{DEFAULT_BASE_PATH, EachformServer};
pub use studio::{
    ResolveAuthor, STUDIO_INSTANCE_HEADER, StudioAuthor, StudioAuthoringOptions,
    StudioControlPlane, StudioEngine, StudioOptions, studio_instance_for,
};
pub use submit_audit::SubmitAuditSink;
pub use warm_up::WarmUp;

/// The protocol crate this SDK speaks (trust roots, documents, signing).
pub use eachform_protocol as protocol;
