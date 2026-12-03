use laravel::model::model;
use laravel::str::Uuid;
use laravel::time::Timestamp;

use crate::models::Role;

/// An owner's invitation of an email address into an organization with a role. Single use and
/// expiring; only the SHA-256 of its token is stored.
#[model]
pub struct Invitation {
    pub id: Uuid,
    pub organization_id: Uuid,
    pub email: String,
    pub role: Role,
    #[serde(skip)]
    pub token_hash: String,
    pub invited_by: Option<i64>,
    pub expires_at: Timestamp,
    pub accepted_at: Option<Timestamp>,
    pub accepted_by: Option<i64>,
    pub revoked_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

impl Invitation {
    /// Neither accepted, revoked nor expired.
    pub fn is_open(&self) -> bool {
        self.accepted_at.is_none()
            && self.revoked_at.is_none()
            && laravel::now().timestamp().as_second() < self.expires_at.as_second()
    }
}
