use laravel::model::{BelongsTo, Faker, IntoCreate, create, factory, model};
use laravel::str::Uuid;
use laravel::time::Timestamp;

use crate::models::HostApplication;

#[model]
pub struct Feature {
    pub id: Uuid,
    pub application_id: Uuid,
    pub slug: String,
    #[serde(skip)]
    pub owner_environment_id: Option<Uuid>,
    #[serde(skip)]
    pub owner_tenant_id: Option<Uuid>,
    #[serde(skip)]
    pub studio_fixture_key: Option<String>,
    /// A tenant's own feature's name (E3-c); `None` for provider features and M1 fixtures.
    pub display_name: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub application: BelongsTo<HostApplication>,
}

impl Feature {
    pub const STUDIO_SLUG_PREFIX: &str = "studio-tenant-";

    pub fn is_studio_slug(slug: &str) -> bool {
        slug.strip_prefix(Self::STUDIO_SLUG_PREFIX).is_some_and(|suffix| {
            suffix.len() == 32 && suffix.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        })
    }

    /// A feature a tenant made in Studio (not an M1 fixture): it has a display name.
    pub fn is_tenant_made(&self) -> bool {
        self.owner_tenant_id.is_some() && self.studio_fixture_key.is_none()
    }

    /// A display name: trimmed, 1 to 80 characters, no control characters.
    pub fn clean_name(name: &str) -> Option<String> {
        let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
        (!name.is_empty() && name.chars().count() <= 80 && !name.chars().any(char::is_control)).then_some(name)
    }

    /// The protocol's feature id pattern: `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, at most 64 characters.
    pub fn is_valid_slug(slug: &str) -> bool {
        slug.len() <= 64
            && slug.starts_with(|c: char| c.is_ascii_lowercase())
            && slug
                .split('-')
                .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()))
    }
}

/// One immutable revision of a feature's source bundle (stored as a blob under its digest).
#[model]
pub struct FeatureDraft {
    pub id: Uuid,
    pub feature_id: Uuid,
    pub revision: i64,
    pub source_digest: String,
    pub file_count: i32,
    pub source_size: i64,
    pub author_id: Option<i64>,
    #[serde(skip)]
    pub tenant_actor_id: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// An internal note on a feature, added by one of the organization's own features through the
/// Console's `features.addNote` action (DF-7c). One per (organization, idempotency key).
#[model]
pub struct FeatureNote {
    pub id: Uuid,
    pub organization_id: Uuid,
    pub feature_id: Uuid,
    pub author_id: i64,
    pub body: String,
    #[serde(skip)]
    pub idempotency_key: String,
    #[serde(skip)]
    pub trace_id: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[factory(Feature)]
pub struct FeatureFactory;

impl FeatureFactory {
    fn definition(fake: &mut Faker) -> impl IntoCreate<Feature> {
        create!(Feature {
            application: HostApplication::factory(),
            slug: fake.unique().slug(),
        })
    }
}
