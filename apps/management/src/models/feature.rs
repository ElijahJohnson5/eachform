use laravel::model::{BelongsTo, Faker, IntoCreate, create, factory, model};
use laravel::str::Uuid;
use laravel::time::Timestamp;

use crate::models::HostApplication;

#[model]
pub struct Feature {
    pub id: Uuid,
    pub application_id: Uuid,
    pub slug: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub application: BelongsTo<HostApplication>,
}

impl Feature {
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
