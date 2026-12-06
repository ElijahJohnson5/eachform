//! Hand-written serde types for the protocol documents.
//!
//! The JSON Schemas in `protocol/schemas` are the source of truth and are always applied first
//! (see [`crate::decode`]); these types are the ergonomic view after validation. Names and string
//! patterns stay `String` because the schema already enforced them. Conformance tests decode every
//! valid fixture into these types and require the re-serialized canonical form to be
//! byte-identical, so a missing or misnamed field fails CI.

mod contracts;
mod guards;
mod manifest;
mod menu;
mod pages;
mod plan_expressions;
mod plan_guards;
mod plan_summary;
mod plans;
mod reference_hook;
mod runtime;
mod slots;
mod storage;
mod submit;
mod ui_board;
mod ui_nodes;
mod ui_summary;
mod ui_tree;

pub use contracts::*;
pub use guards::*;
pub use manifest::*;
pub use menu::*;
pub use pages::*;
pub use plan_expressions::*;
pub use plan_guards::*;
pub use plan_summary::*;
pub use plans::*;
pub use reference_hook::*;
pub use runtime::*;
pub use slots::*;
pub use storage::*;
pub use submit::*;
pub use ui_board::*;
pub use ui_nodes::*;
pub use ui_summary::*;
pub use ui_tree::*;

use serde::Serialize;

use crate::documents::Document;

/// A document type with a JSON Schema in the registry.
pub trait WireDocument: Serialize + serde::de::DeserializeOwned {
    /// Registry entry used to validate this type.
    const DOCUMENT: Document;
}
