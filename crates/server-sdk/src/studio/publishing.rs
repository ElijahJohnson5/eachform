//! The publishing operations the relay forwards (ADR-0020, ADR-0033, ADR-0043), as the TS
//! relay's `studio-publishing.ts`: offered revisions and their previews, publication requests,
//! restores, renaming and turning off or on a feature the tenant made. Each has a fixed path,
//! an exact body shape (or none) and a response cap, and its answer is checked against the
//! request and the host's tenant before it reaches the browser.

use serde_json::{Map, Value};

use super::bodies::PublishingBody;
use super::patterns::{is_code, is_slug, is_uuid, js_len, text};
use crate::context::TrustedContext;

pub(crate) const MAX_PREVIEW_BYTES: usize = 768 * 1024;
pub(crate) const MAX_FEATURES_BYTES: usize = 128 * 1024;
pub(crate) const MAX_PUBLICATION_BYTES: usize = 16 * 1024;

/// What a successful answer must be.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Accepts {
    Features,
    OfferPreview(String),
    Publication(Option<String>),
    Switch(String),
    Name(String),
}

#[derive(Debug, Clone)]
pub(crate) struct PublishingOperation {
    pub(crate) method: http::Method,
    pub(crate) path: String,
    pub(crate) body: Option<PublishingBody>,
    /// Changes what is live: the author must be a publisher (re-checked here, every time).
    pub(crate) publishes: bool,
    pub(crate) max_response_bytes: usize,
    pub(crate) accepts: Accepts,
}

fn feature_id(id: &str) -> bool {
    js_len(id) <= 80 && is_slug(id)
}

/// The publishing operation of a browser request, or `None`.
pub(crate) fn publishing_operation(
    method: &http::Method,
    segments: &[String],
) -> Option<PublishingOperation> {
    let surface = segments.first().map(String::as_str);
    let id = segments.get(1).map(String::as_str);
    let action = segments.get(2).map(String::as_str);
    let get = *method == http::Method::GET;
    let post = *method == http::Method::POST;
    let operation = |path: String, body, publishes, max, accepts| PublishingOperation {
        method: method.clone(),
        path,
        body,
        publishes,
        max_response_bytes: max,
        accepts,
    };
    match (surface, id, action, segments.len()) {
        (Some("features"), _, _, 1) if get => Some(operation(
            "features".to_owned(),
            None,
            false,
            MAX_FEATURES_BYTES,
            Accepts::Features,
        )),
        (Some("offers"), Some(id), Some("preview"), 3) if get && is_uuid(id) => Some(operation(
            format!("offers/{id}/preview"),
            None,
            false,
            MAX_PREVIEW_BYTES,
            Accepts::OfferPreview(id.to_owned()),
        )),
        (Some("offers"), Some(id), Some("publication"), 3) if post && is_uuid(id) => {
            Some(operation(
                format!("offers/{id}/publication"),
                Some(PublishingBody::Publication),
                true,
                MAX_PUBLICATION_BYTES,
                Accepts::Publication(None),
            ))
        }
        (Some("publications"), Some(id), None, 2) if get && is_uuid(id) => Some(operation(
            format!("publications/{id}"),
            None,
            false,
            MAX_PUBLICATION_BYTES,
            Accepts::Publication(Some(id.to_owned())),
        )),
        (Some("features"), Some(id), Some("rollback"), 3) if post && feature_id(id) => {
            Some(operation(
                format!("features/{id}/rollback"),
                Some(PublishingBody::Rollback),
                true,
                MAX_PUBLICATION_BYTES,
                Accepts::Publication(None),
            ))
        }
        (Some("features"), Some(id), Some(action @ ("turn-off" | "turn-on")), 3)
            if post && feature_id(id) =>
        {
            Some(operation(
                format!("features/{id}/{action}"),
                Some(PublishingBody::Switch),
                true,
                MAX_PUBLICATION_BYTES,
                Accepts::Switch(id.to_owned()),
            ))
        }
        (Some("features"), Some(id), Some("name"), 3) if post && feature_id(id) => Some(operation(
            format!("features/{id}/name"),
            Some(PublishingBody::Name),
            false,
            MAX_PUBLICATION_BYTES,
            Accepts::Name(id.to_owned()),
        )),
        _ => None,
    }
}

/// Whether a 2xx answer belongs to this request and the host's tenant.
pub(crate) fn accepts(
    accepts: &Accepts,
    value: &Map<String, Value>,
    context: &TrustedContext,
) -> bool {
    match accepts {
        Accepts::Features => value.get("features").is_some_and(Value::is_array),
        Accepts::OfferPreview(id) => {
            value
                .get("offer")
                .and_then(Value::as_object)
                .is_some_and(|offer| text(offer, "id") == Some(id.as_str()))
                && text(value, "tenant") == Some(context.tenant_id.as_str())
        }
        Accepts::Publication(id) => {
            text(value, "id")
                .is_some_and(|found| is_uuid(found) && id.as_deref().is_none_or(|id| id == found))
                && text(value, "state").is_some_and(is_code)
        }
        Accepts::Switch(id) => {
            text(value, "feature") == Some(id.as_str())
                && matches!(text(value, "state"), Some("enabled" | "disabled"))
        }
        Accepts::Name(id) => {
            text(value, "feature") == Some(id.as_str())
                && value.get("name").is_some_and(Value::is_string)
        }
    }
}
