use laravel::model::model;
use laravel::str::Uuid;
use laravel::time::Timestamp;

/// An immutable capability catalog a host exported for one environment (ADR-0027), by digest,
/// with the digest of the contract it was derived from.
#[model]
pub struct CatalogSnapshot {
    pub id: Uuid,
    pub environment_id: Uuid,
    pub digest: String,
    pub contract_digest: String,
    pub catalog: serde_json::Value,
    pub registered_by: Option<i64>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
