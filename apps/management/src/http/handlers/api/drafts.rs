use adaptive_protocol::DraftCreated;
use laravel::prelude::*;

use crate::actions::drafts;
use crate::http::api;

/// `POST /api/v1/apps/{app}/features/{feature}/drafts`: 201 for a new revision, 200 when the
/// same source was pushed before.
pub async fn store(Params((app, feature)): Params<(String, String)>, request: Request) -> laravel::Result<Response> {
    let (member, trace) = api::member(&request).await?;
    let (draft, created) = drafts::push(&member, &trace, &app, &feature, api::body(&request)).await?;

    let status = if created { StatusCode::CREATED } else { StatusCode::OK };
    let created = DraftCreated {
        revision: u64::try_from(draft.revision)?,
        source_digest: draft.source_digest,
    };
    Ok((status, Json(created)).into_response())
}
