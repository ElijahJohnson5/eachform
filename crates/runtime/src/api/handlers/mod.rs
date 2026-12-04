//! Request handling: routing, authentication, the signed endpoints.

mod guards;
mod pages;
mod signed;
mod slots;

use std::sync::PoisonError;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use eachform_protocol::signing;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::{Body, Bytes};
use hyper::header::{
    CACHE_CONTROL, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, HeaderMap, HeaderValue,
};
use hyper::{Method, Request, Response, StatusCode};
use serde::Serialize;
use tracing::{info, warn};

use super::replay::NonceCheck;
use super::server::ConnectionHandle;
use super::{ApiOptions, Runtime, Serving, host, replay};
use crate::sandbox::UnavailableKind;
use guards::guard_without_state;
use pages::{navigation_without_state, page_without_state};
use signed::{ResponseSeal, SignatureHeaders};
use slots::slot_without_state;

/// Health route.
pub(crate) const HEALTH_PATH: &str = "/v1/health";
/// Guard evaluation route.
pub(crate) const EVALUATE_GUARD_PATH: &str = "/v1/evaluate-guard";
/// Slot resolution route.
pub(crate) const RESOLVE_SLOT_PATH: &str = "/v1/resolve-slot";
/// Navigation entries route (pages, ADR-0015).
pub(crate) const RESOLVE_NAVIGATION_PATH: &str = "/v1/resolve-navigation";
/// Page resolution route (pages, ADR-0015).
pub(crate) const RESOLVE_PAGE_PATH: &str = "/v1/resolve-page";
/// Installation index route (managed mode).
pub(crate) const INSTALLATION_INDEX_PATH: &str = "/v1/installation-index";
/// Guard readiness attestation route (ADR-0021).
pub(crate) const GUARD_READINESS_PATH: &str = "/v1/guard-readiness";

/// A response body.
pub(crate) type ResponseBody = Full<Bytes>;

impl Runtime {
    /// Handles one request. Never panics and never echoes request content.
    pub async fn handle<B>(&self, request: Request<B>) -> Response<ResponseBody>
    where
        B: Body<Data = Bytes> + Send + 'static,
        B::Error: std::error::Error + Send + Sync + 'static,
    {
        let started = Instant::now();
        let path = request.uri().path().to_owned();
        let method = request.method().clone();
        let response = match (path.as_str(), &method) {
            (HEALTH_PATH, &Method::GET) => {
                let allowed_hosts = &self.inner.options.allowed_hosts;
                if host::allowed(request.headers(), request.uri(), allowed_hosts) {
                    self.health()
                } else {
                    error(StatusCode::MISDIRECTED_REQUEST, "host_not_allowed")
                }
            }
            (
                EVALUATE_GUARD_PATH
                | RESOLVE_SLOT_PATH
                | RESOLVE_NAVIGATION_PATH
                | RESOLVE_PAGE_PATH
                | GUARD_READINESS_PATH,
                &Method::POST,
            )
            | (INSTALLATION_INDEX_PATH, &Method::GET) => {
                let mut seal = None;
                let response = self.authenticated(request, &mut seal).await;
                match seal {
                    Some(seal) => seal.apply(&self.inner.keys, response).await,
                    None => response,
                }
            }
            (
                HEALTH_PATH
                | EVALUATE_GUARD_PATH
                | RESOLVE_SLOT_PATH
                | RESOLVE_NAVIGATION_PATH
                | RESOLVE_PAGE_PATH
                | INSTALLATION_INDEX_PATH
                | GUARD_READINESS_PATH,
                _,
            ) => error(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed"),
            _ => error(StatusCode::NOT_FOUND, "not_found"),
        };
        if path != HEALTH_PATH {
            info!(
                %method,
                path = %route_label(&path),
                status = response.status().as_u16(),
                elapsed_ms = elapsed_ms(started),
                "request"
            );
        }
        response
    }

    /// Authenticates and serves a signed route. Sets `seal` once the request signature has
    /// verified: from then on, every response is MACed (`protocol/README.md`, "Signed
    /// responses").
    async fn authenticated<B>(
        &self,
        request: Request<B>,
        seal: &mut Option<ResponseSeal>,
    ) -> Response<ResponseBody>
    where
        B: Body<Data = Bytes> + Send + 'static,
        B::Error: std::error::Error + Send + Sync + 'static,
    {
        let options = &self.inner.options;
        let (parts, body) = request.into_parts();
        // The signed path never carries a query, and v1 bodies are never content-encoded.
        if parts.uri.query().is_some() {
            return error(StatusCode::BAD_REQUEST, "query_not_allowed");
        }
        if parts.headers.contains_key(CONTENT_ENCODING) {
            return error(StatusCode::BAD_REQUEST, "content_encoding_not_supported");
        }
        // Canonical order: headers, key, timestamp, signature, nonce.
        let headers = match SignatureHeaders::from(
            parts.method.as_str(),
            parts.uri.path(),
            &parts.headers,
            &self.inner.keys,
            &self.inner.freshness,
        ) {
            Ok(headers) => headers,
            Err(reason) => return unauthorized(reason, None),
        };
        let body = match read_body(&parts.headers, body, options).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        let body_sha256 = signing::body_sha256_hex(&body);
        let signing_string = signing::signing_string(
            parts.method.as_str(),
            parts.uri.path(),
            &headers.timestamp,
            &headers.nonce,
            &body_sha256,
        );
        let Ok(signing_string) = signing_string else {
            return unauthorized("unsignable request", Some(&headers.key_id));
        };
        if !self
            .inner
            .keys
            .verify(&headers.key_id, &signing_string, &headers.signature)
        {
            return unauthorized("signature mismatch", Some(&headers.key_id));
        }
        *seal = Some(ResponseSeal {
            key_id: headers.key_id.clone(),
            method: parts.method.as_str().to_owned(),
            path: parts.uri.path().to_owned(),
            timestamp: headers.timestamp.clone(),
            nonce: headers.nonce.clone(),
            request_body_sha256: body_sha256,
        });
        // Recorded only after a valid signature, so unsigned traffic cannot fill the cache;
        // remembered while the timestamp is acceptable, in the key's and tenant's partition.
        let tenant = replay::tenant_of(&body);
        let check = self
            .inner
            .replay
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .check_and_insert_for(
                &headers.key_id,
                tenant.as_deref(),
                &headers.nonce,
                self.inner.freshness.expiry(headers.timestamp_ms),
                now_ms(),
            );
        match check {
            NonceCheck::Fresh => {
                // A valid signed request: the connection leaves the unauthenticated budget.
                if let Some(connection) = parts.extensions.get::<ConnectionHandle>() {
                    connection.authenticate();
                }
            }
            NonceCheck::Replayed => return unauthorized("nonce replayed", Some(&headers.key_id)),
            NonceCheck::Full => {
                warn!(key_id = %headers.key_id, "replay cache full for this tenant; refusing request");
                return error(StatusCode::SERVICE_UNAVAILABLE, "replay_cache_full");
            }
            NonceCheck::KeyFull => {
                warn!(key_id = %headers.key_id, "replay cache full for this key; refusing request");
                return error(StatusCode::SERVICE_UNAVAILABLE, "replay_cache_full");
            }
        }

        let path = parts.uri.path();
        if path == INSTALLATION_INDEX_PATH {
            return self.installation_index();
        }
        let serving = self.serving();
        if matches!(serving, Serving::Unknown) && !self.is_managed() {
            warn!("installation state unknown; refusing request");
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "installation_state_unknown",
            );
        }
        let key_id = headers.key_id.as_str();
        let handled = async {
            match (path, &serving) {
                (GUARD_READINESS_PATH, _) => self.guard_readiness(key_id, &serving, &body),
                (EVALUATE_GUARD_PATH, Serving::Active(active)) => {
                    self.evaluate_guard(active, key_id, body).await
                }
                (EVALUATE_GUARD_PATH, _) => guard_without_state(&serving, &body),
                (RESOLVE_NAVIGATION_PATH, Serving::Active(active)) => {
                    self.resolve_navigation(active.installations(), &body)
                }
                (RESOLVE_NAVIGATION_PATH, _) => navigation_without_state(&serving, &body),
                (RESOLVE_PAGE_PATH, Serving::Active(active)) => {
                    self.resolve_page(active.installations(), &body)
                }
                (RESOLVE_PAGE_PATH, _) => page_without_state(&serving, &body),
                (_, Serving::Active(active)) => self.resolve_slot(active.installations(), &body),
                (_, _) => slot_without_state(&serving, &body),
            }
        };
        match tokio::time::timeout(options.request_timeout, handled).await {
            Ok(response) => response,
            Err(_) => {
                warn!(path, "request timed out");
                error(StatusCode::SERVICE_UNAVAILABLE, "timeout")
            }
        }
    }

    fn health(&self) -> Response<ResponseBody> {
        json(StatusCode::OK, &self.health_report())
    }

    /// `GET /v1/installation-index`: the active snapshot's signed index envelope as received
    /// (canonical JSON), also after the lease ended (the SDK checks `notAfter` itself); 404 in
    /// local mode or before any snapshot is active.
    fn installation_index(&self) -> Response<ResponseBody> {
        let index = self
            .active()
            .and_then(|active| active.lease().map(|lease| lease.index_envelope.clone()));
        match index {
            Some(bytes) => {
                let mut response = Response::new(Full::new(bytes));
                response
                    .headers_mut()
                    .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                no_store(response)
            }
            None => error(StatusCode::NOT_FOUND, "not_found"),
        }
    }
}

/// Reads the body: `content-length` is checked first, then the stream is cut at the limit and
/// bounded in time. Every failure is a 400.
async fn read_body<B>(
    headers: &HeaderMap,
    body: B,
    options: &ApiOptions,
) -> Result<Bytes, Response<ResponseBody>>
where
    B: Body<Data = Bytes> + Send + 'static,
    B::Error: std::error::Error + Send + Sync + 'static,
{
    let max = options.max_body_bytes;
    if let Some(length) = headers.get(CONTENT_LENGTH) {
        let length = length.to_str().ok().and_then(|v| v.parse::<u64>().ok());
        match length {
            Some(length) if length <= max as u64 => {}
            Some(_) => return Err(error(StatusCode::BAD_REQUEST, "body_too_large")),
            None => return Err(error(StatusCode::BAD_REQUEST, "invalid_content_length")),
        }
    }
    let collected =
        tokio::time::timeout(options.body_read_timeout, Limited::new(body, max).collect()).await;
    match collected {
        Ok(Ok(collected)) => Ok(collected.to_bytes()),
        Ok(Err(cause)) => {
            let too_large = cause
                .downcast_ref::<http_body_util::LengthLimitError>()
                .is_some();
            Err(error(
                StatusCode::BAD_REQUEST,
                if too_large {
                    "body_too_large"
                } else {
                    "body_unreadable"
                },
            ))
        }
        Err(_) => Err(error(StatusCode::BAD_REQUEST, "body_timeout")),
    }
}

/// 401 with an empty body. The reason is logged, never returned.
fn unauthorized(reason: &'static str, key_id: Option<&str>) -> Response<ResponseBody> {
    warn!(reason, key_id, "request rejected: unauthorized");
    let mut response = Response::new(Full::new(Bytes::new()));
    *response.status_mut() = StatusCode::UNAUTHORIZED;
    no_store(response)
}

/// `{"error": code}` with `status` (for sibling API modules).
pub(crate) fn error_response(status: StatusCode, code: &'static str) -> Response<ResponseBody> {
    error(status, code)
}

/// `value` as a JSON response with `status` (for sibling API modules).
pub(crate) fn json_response<T: Serialize>(status: StatusCode, value: &T) -> Response<ResponseBody> {
    json(status, value)
}

/// `{"error": code}` with `status`.
fn error(status: StatusCode, code: &'static str) -> Response<ResponseBody> {
    json(status, &serde_json::json!({ "error": code }))
}

fn json<T: Serialize>(status: StatusCode, value: &T) -> Response<ResponseBody> {
    let (status, bytes) = match serde_json::to_vec(value) {
        Ok(bytes) => (status, bytes),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            br#"{"error":"internal"}"#.to_vec(),
        ),
    };
    let mut response = Response::new(Full::new(Bytes::from(bytes)));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    no_store(response)
}

fn no_store(mut response: Response<ResponseBody>) -> Response<ResponseBody> {
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Known routes are logged as is; anything else as `other`, so probes cannot fill logs with
/// arbitrary text.
fn route_label(path: &str) -> &'static str {
    match path {
        HEALTH_PATH => HEALTH_PATH,
        EVALUATE_GUARD_PATH => EVALUATE_GUARD_PATH,
        RESOLVE_SLOT_PATH => RESOLVE_SLOT_PATH,
        RESOLVE_NAVIGATION_PATH => RESOLVE_NAVIGATION_PATH,
        RESOLVE_PAGE_PATH => RESOLVE_PAGE_PATH,
        INSTALLATION_INDEX_PATH => INSTALLATION_INDEX_PATH,
        GUARD_READINESS_PATH => GUARD_READINESS_PATH,
        _ => "other",
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, duration_ms)
}

fn duration_ms(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

/// Milliseconds since `started`, to the microsecond.
fn elapsed_ms(started: Instant) -> f64 {
    (started.elapsed().as_secs_f64() * 1_000_000.0).round() / 1000.0
}

/// The protocol's name for an unavailable kind, e.g. `invalid_input`.
fn wire_name(kind: &UnavailableKind) -> String {
    serde_json::to_value(kind)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_paths_are_logged_as_other() {
        assert_eq!(route_label("/v1/health"), HEALTH_PATH);
        assert_eq!(route_label("/\u{1b}[31mx"), "other");
        assert_eq!(wire_name(&UnavailableKind::InvalidInput), "invalid_input");
    }
}
