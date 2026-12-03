//! The runtime's private HTTP API (draft `docs/plans/phase1-shared-contracts.md` §1).

pub mod auth;
pub mod replay;
pub mod wire_draft;

pub use auth::{Keys, KeysError};
