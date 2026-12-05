//! `POST /api/v1/apps/{app}/environments` (E7-d): `eachform link --create`.

use laravel::http::Created;
use laravel::prelude::*;

use crate::actions::app_directory::{self, EnvironmentView, NewEnvironment};
use crate::http::api;
use crate::support::json;

/// `POST /api/v1/apps/{app}/environments` (owners, `apps:write`): `{ "name", "isTest"?,
/// "leaseSeconds"? }`, a test environment unless `isTest` is false; 409 when the name exists.
pub async fn store(Params(app): Params<String>, request: Request) -> laravel::Result<Created<EnvironmentView>> {
    let (member, trace) = api::member(&request).await?;
    let body: NewEnvironment = json::decode(api::body(&request), app_directory::MAX_BODY_BYTES)?;
    Ok(Created(
        app_directory::create_environment(&member, &trace, &app, &body).await?,
    ))
}
