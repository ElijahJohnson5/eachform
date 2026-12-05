//! `GET`/`POST /api/v1/apps` (E7-d): what `eachform link` lists and creates.

use laravel::http::Created;
use laravel::prelude::*;

use crate::actions::app_directory::{self, AppView, Directory, NewApp};
use crate::http::api;
use crate::support::json;

/// `GET /api/v1/apps` (any member): the token's organization, the member's role, whether they
/// may create apps (owners with `apps:write`), and every app with its environments.
pub async fn index(request: Request) -> laravel::Result<Json<Directory>> {
    let (member, _) = api::member(&request).await?;
    Ok(Json(app_directory::directory(&member).await?))
}

/// `POST /api/v1/apps` (owners, `apps:write`): `{ "slug", "name"? }`; 409 when the slug exists.
pub async fn store(request: Request) -> laravel::Result<Created<AppView>> {
    let (member, trace) = api::member(&request).await?;
    let body: NewApp = json::decode(api::body(&request), app_directory::MAX_BODY_BYTES)?;
    Ok(Created(app_directory::create_app(&member, &trace, &body).await?))
}

/// `GET /api/v1/apps/{app}` (any member): the app and its environments.
pub async fn show(Params(app): Params<String>, request: Request) -> laravel::Result<Json<AppView>> {
    let (member, _) = api::member(&request).await?;
    Ok(Json(app_directory::show(&member, &app).await?))
}
