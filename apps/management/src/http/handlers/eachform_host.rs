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
//!   host. The body is limited to 16 KiB before it is read (`LimitBody`), 32 KiB below
//!   `orgs/{org}/studio/` (a Studio edit, `POST …/ops`, may be that big).
//! - **Studio** (DF-8b, `eachform::studio`): `studio/...` goes through `handle_streaming`, and a
//!   turn's event stream is passed on chunk by chunk, unbuffered and uncompressed. The caller
//!   rides along as a request extension, since the SDK never sees `orgs/{org}`. A non-member gets
//!   the same uniform `404` as on the other routes.
//! - **Off** (D7): with `EACHFORM_CONSOLE_FEATURES` not on, the route answers what any unknown
//!   path answers, and no SDK exists.

use bytes::Bytes;
use laravel::config::Section;
use laravel::http::Streamed;
use laravel::prelude::*;
use laravel::stream::{Stream, stream};
use serde_json::json;

use crate::config::console_features::ConsoleFeatures;
use crate::eachform::context::SessionContext;
use crate::eachform::host::{self, BASE_PATH, ConsoleHost};
use crate::eachform::studio::{self, StudioCaller};
use crate::models::User;

/// The largest browser request body (the SDK's own limit).
pub const MAX_BODY_BYTES: usize = 16_384;
/// The largest Studio request body (an edit's ops).
pub const MAX_STUDIO_BODY_BYTES: usize = 32_768;

pub async fn handle(config: Section<ConsoleFeatures>, request: Request) -> laravel::Result<Response> {
    if !config.is_on() {
        return Err(laravel::abort(404));
    }
    let console = host::resolve().await?;
    let (organization, path) = split_organization(request.path());
    let user: Option<User> = request.user().await?;
    if studio::is_studio_path(&path) {
        return handle_studio(&console, &request, user, organization, &path).await;
    }
    let context = SessionContext::new(user, organization);

    let answer = console.server.handle(to_sdk(&request, &path)?, &context).await;
    if context.is_outsider() && answer.status() == http::StatusCode::UNAUTHORIZED {
        return Ok(not_found());
    }
    Ok(from_sdk(answer))
}

/// A Studio request: the relay, streamed.
async fn handle_studio(
    console: &ConsoleHost,
    request: &Request,
    user: Option<User>,
    organization: Option<String>,
    path: &str,
) -> laravel::Result<Response> {
    let caller = StudioCaller::new(user.as_ref().map(|user| user.id), organization.clone());
    let context = SessionContext::new(user, organization).for_studio();
    let mut sdk = to_sdk(request, path)?;
    sdk.extensions_mut().insert(caller.clone());
    let answer = console.server.handle_streaming(sdk, &context).await;
    let refused = matches!(answer.status().as_u16(), 401 | 403);
    if refused && (caller.is_outsider() || context.is_outsider()) {
        return Ok(not_found());
    }
    let (parts, mut body) = answer.into_parts();
    if !body.is_stream() {
        return Ok(from_sdk(http::Response::from_parts(parts, body.collect().await)));
    }
    let chunks = stream! {
        while let Some(chunk) = body.next_chunk().await {
            yield chunk;
        }
    };
    Ok(streamed(parts.status, parts.headers, chunks))
}

/// A response sent chunk by chunk as `chunks` yields them, with the SDK's status and headers
/// (and Laravel's `x-accel-buffering: no`, so a proxy does not hold them back either).
fn streamed<S>(status: http::StatusCode, headers: http::HeaderMap, chunks: S) -> Response
where
    S: Stream<Item = Bytes> + Send + 'static,
{
    let mut response = Response::new(Streamed::new(chunks));
    *response.status_mut() = status;
    response.headers_mut().extend(headers);
    response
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
    use laravel::stream::StreamExt;

    use super::*;

    /// Each chunk reaches the client as it is made: the first is there before the second exists.
    #[tokio::test]
    async fn studio_streams_are_passed_on_unbuffered() {
        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel::<Bytes>();
        let chunks = stream! {
            while let Some(chunk) = receiver.recv().await {
                yield chunk;
            }
        };
        let mut headers = http::HeaderMap::new();
        headers.insert("content-type", "text/event-stream; charset=utf-8".parse().unwrap());
        let response = streamed(http::StatusCode::OK, headers, chunks);
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["content-type"], "text/event-stream; charset=utf-8");
        assert_eq!(response.headers()["x-accel-buffering"], "no");
        assert!(response.headers().get("content-length").is_none());

        let mut body = response.into_http().into_body().into_data_stream();
        sender.send(Bytes::from_static(b"event: status\n\n")).unwrap();
        let first = tokio::time::timeout(std::time::Duration::from_secs(5), body.next()).await;
        assert_eq!(first.unwrap().unwrap().unwrap(), "event: status\n\n");
        sender.send(Bytes::from_static(b"event: saved\n\n")).unwrap();
        drop(sender);
        assert_eq!(body.next().await.unwrap().unwrap(), "event: saved\n\n");
        assert!(body.next().await.is_none());
    }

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
