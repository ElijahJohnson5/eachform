//! `/api/eachform/{*rest}`: the Laravel Rust adapter of the Console's Eachform host SDK
//! (`crate::eachform`). It converts the request for the SDK and the SDK's answer back, and
//! supplies identity from the session; everything else (method, CSRF header, fetch metadata,
//! origin allowlist, content type, size, strict parse, slot lookup, signed runtime call, fail
//! closed) is the SDK's, in the TS SDK's order.
//!
//! - **Which organization**: `/api/eachform/orgs/{org}/slots` names it below the SDK's base
//!   path; the adapter strips `orgs/{org}` so the SDK sees `/api/eachform/slots`. A path without
//!   it reaches the SDK as is: `GET /api/eachform/slots` answers `405`, which is what `eachform
//!   doctor` checks, and a signed-in `POST` there is the uniform `404` (no organization).
//! - **Identity** comes from the session and the membership only (`eachform::context`). A
//!   guest gets the SDK's JSON `401`; a non-member gets the same `404` as an organization that
//!   does not exist, and the runtime is never called for them.
//! - **CSRF**: Laravel's `PreventRequestForgery` is lifted on this route only (`routes/web.rs`):
//!   the browser client sends no Laravel token, and the SDK's checks are the defense, as in a TS
//!   host. The body is limited to 16 KiB before it is read (`LimitBody`).
//! - **Off** (D7): with `EACHFORM_CONSOLE_FEATURES` not on, the route answers what any unknown
//!   path answers, and no SDK exists.

use bytes::Bytes;
use laravel::config::Section;
use laravel::prelude::*;
use serde_json::json;

use crate::config::console_features::ConsoleFeatures;
use crate::eachform::context::SessionContext;
use crate::eachform::host::{self, BASE_PATH};
use crate::models::User;

/// The largest browser request body (the SDK's own limit).
pub const MAX_BODY_BYTES: usize = 16_384;

pub async fn handle(config: Section<ConsoleFeatures>, request: Request) -> laravel::Result<Response> {
    if !config.is_on() {
        return Err(laravel::abort(404));
    }
    let console = host::resolve().await?;
    let (organization, path) = split_organization(request.path());
    let user: Option<User> = request.user().await?;
    let context = SessionContext::new(user, organization);

    let answer = console.server.handle(to_sdk(&request, &path)?, &context).await;
    if context.is_outsider() && answer.status() == http::StatusCode::UNAUTHORIZED {
        return Ok(not_found());
    }
    Ok(from_sdk(answer))
}

/// The organization slug the path names below the base path, and the path the SDK sees.
fn split_organization(path: &str) -> (Option<String>, String) {
    let rest = path.strip_prefix(BASE_PATH).unwrap_or_default();
    let mut segments = rest.trim_start_matches('/').splitn(3, '/');
    match (segments.next(), segments.next(), segments.next()) {
        (Some("orgs"), Some(organization), tail) if !organization.is_empty() => (
            Some(organization.to_owned()),
            format!("{BASE_PATH}/{}", tail.unwrap_or_default()),
        ),
        _ => (None, path.to_owned()),
    }
}

fn to_sdk(request: &Request, path: &str) -> laravel::Result<http::Request<Bytes>> {
    let body = request.content().cloned().unwrap_or_default();
    let mut sdk = http::Request::builder()
        .method(request.method().clone())
        .uri(path)
        .body(body)?;
    *sdk.headers_mut() = request.headers().clone();
    Ok(sdk)
}

fn from_sdk(answer: http::Response<Bytes>) -> Response {
    let (parts, body) = answer.into_parts();
    let mut response = Response::new(body);
    *response.status_mut() = parts.status;
    *response.headers_mut() = parts.headers;
    response
}

/// The uniform `404`: what an unknown organization and another organization both get.
fn not_found() -> Response {
    let mut response = Response::new(Bytes::from(json!({ "error": "not_found" }).to_string()));
    *response.status_mut() = http::StatusCode::NOT_FOUND;
    response.with_headers([
        ("content-type", "application/json; charset=utf-8"),
        ("cache-control", "no-store"),
        ("x-content-type-options", "nosniff"),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_organization_sits_below_the_base_path() {
        assert_eq!(
            split_organization("/api/eachform/orgs/acme/slots"),
            (Some("acme".to_owned()), "/api/eachform/slots".to_owned())
        );
        assert_eq!(
            split_organization("/api/eachform/slots"),
            (None, "/api/eachform/slots".to_owned())
        );
        assert_eq!(
            split_organization("/api/eachform/orgs/acme"),
            (Some("acme".to_owned()), "/api/eachform/".to_owned())
        );
        assert_eq!(
            split_organization("/api/eachform/orgs/"),
            (None, "/api/eachform/orgs/".to_owned())
        );
    }
}
