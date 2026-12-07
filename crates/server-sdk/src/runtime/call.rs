//! One call to the runtime: signed (except the health probe), bounded by a deadline on the
//! injected clock, the response body size-limited and, for a signed call, its MAC verified
//! before a single byte is parsed. Failures are classified exactly as the TS SDK does.

use bytes::Bytes;
use eachform_protocol::signing::{
    HEADER_KEY_ID, HEADER_NONCE, HEADER_RESPONSE_SIGNATURE, HEADER_SIGNATURE, HEADER_TIMESTAMP,
    ResponseSigningInput, body_sha256_hex, sign, signing_string, verify_response,
};

use eachform_protocol::attestation::ATTESTATION_HEADER;

use super::ResolvedRuntime;
use super::transport::{TransportRequest, TransportResponse};
use crate::cancel::Cancellation;
use crate::effects::{Clock, Either, Ids, race};

/// Most bytes of a non-200 body read to find the runtime's error code.
const MAX_ERROR_BODY_BYTES: usize = 1024;

/// Why a call produced no trusted 200 body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FailureKind {
    Timeout,
    Unreachable,
    HttpStatus,
    ResponseTooLarge,
    UnauthenticatedResponse,
    /// The caller cancelled.
    Cancelled,
}

impl FailureKind {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Timeout => "timeout",
            Self::Unreachable => "unreachable",
            Self::HttpStatus => "http_status",
            Self::ResponseTooLarge => "response_too_large",
            Self::UnauthenticatedResponse => "unauthenticated_response",
            Self::Cancelled => "cancelled",
        }
    }
}

/// A failed call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Failure {
    pub(crate) kind: FailureKind,
    pub(crate) detail: String,
    pub(crate) status: Option<u16>,
    /// The runtime's `{ "error": code }`, only from an authenticated non-200 answer.
    pub(crate) runtime_error: Option<String>,
}

impl Failure {
    fn new(kind: FailureKind, detail: impl Into<String>) -> Self {
        Self {
            kind,
            detail: detail.into(),
            status: None,
            runtime_error: None,
        }
    }
}

/// A trusted 200 body, or why there is none.
pub(crate) type CallResult = Result<Bytes, Failure>;

/// What to send.
#[derive(Debug, Clone)]
pub(crate) struct CallOptions<'a> {
    pub(crate) method: http::Method,
    pub(crate) path: &'a str,
    pub(crate) body: Option<Bytes>,
    pub(crate) signed: bool,
    /// On the deadline clock.
    pub(crate) deadline: u64,
    pub(crate) max_response_bytes: usize,
}

/// What a signed request was bound to, for its response MAC.
struct Sent {
    timestamp: String,
    nonce: String,
    body_sha256: String,
}

/// Exactly one value of header `name`, as text.
fn single_header<'a>(headers: &'a http::HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let first = values.next()?;
    if values.next().is_some() {
        return None;
    }
    first.to_str().ok()
}

fn response_mac_problem(
    runtime: &ResolvedRuntime,
    method: &str,
    path: &str,
    sent: &Sent,
    response: &TransportResponse,
    body: &[u8],
) -> Option<&'static str> {
    let Some(signature) = single_header(&response.headers, HEADER_RESPONSE_SIGNATURE) else {
        return Some(
            if response.headers.contains_key(HEADER_RESPONSE_SIGNATURE) {
                "response signature invalid"
            } else {
                "response signature missing"
            },
        );
    };
    if single_header(&response.headers, HEADER_KEY_ID) != Some(runtime.key_id.as_str()) {
        return Some("response key id missing or not the request key id");
    }
    let response_sha = body_sha256_hex(body);
    let input = ResponseSigningInput {
        key_id: &runtime.key_id,
        status: response.status,
        method,
        path,
        timestamp: &sent.timestamp,
        nonce: &sent.nonce,
        request_body_sha256: &sent.body_sha256,
        response_body_sha256: &response_sha,
    };
    let verified = input
        .signing_string()
        .is_ok_and(|s| verify_response(&runtime.response_key, &s, Some(signature)));
    if verified {
        None
    } else {
        Some("response signature invalid")
    }
}

/// `{ "error": code }` with `code` matching `^[a-z_]{1,64}$`.
fn error_code(body: &[u8]) -> Option<String> {
    let parsed: serde_json::Value = serde_json::from_slice(body).ok()?;
    let code = parsed.get("error")?.as_str()?;
    let valid =
        (1..=64).contains(&code.len()) && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_');
    valid.then(|| code.to_owned())
}

/// Calls the runtime. Never panics; every outcome other than an authenticated 200 is a
/// [`Failure`].
pub(crate) async fn call_runtime(
    runtime: &ResolvedRuntime,
    clock: &dyn Clock,
    ids: &dyn Ids,
    options: CallOptions<'_>,
) -> CallResult {
    call_runtime_attested(runtime, clock, ids, options, None)
        .await
        .map(|(body, _)| body)
}

/// [`call_runtime`], cancellable, also returning the runtime's self-MACed attestation header
/// of a signed call (ADR-0021), when it sent one.
pub(crate) async fn call_runtime_attested(
    runtime: &ResolvedRuntime,
    clock: &dyn Clock,
    ids: &dyn Ids,
    options: CallOptions<'_>,
    cancel: Option<&Cancellation>,
) -> Result<(Bytes, Option<String>), Failure> {
    if cancel.is_some_and(Cancellation::is_cancelled) {
        return Err(Failure::new(FailureKind::Cancelled, "aborted by caller"));
    }
    if options.deadline <= clock.deadline_ms() {
        return Err(Failure::new(
            FailureKind::Timeout,
            "deadline elapsed before sending",
        ));
    }
    let body = options.body.clone().unwrap_or_default();
    let mut headers = vec![("accept".to_owned(), "application/json".to_owned())];
    if options.body.is_some() {
        headers.push(("content-type".to_owned(), "application/json".to_owned()));
    }
    let method = options.method.as_str().to_owned();
    let sent = if options.signed {
        let sent = Sent {
            timestamp: clock.unix_ms().to_string(),
            nonce: ids.nonce(),
            body_sha256: body_sha256_hex(&body),
        };
        let signature = signing_string(
            &method,
            options.path,
            &sent.timestamp,
            &sent.nonce,
            &sent.body_sha256,
        )
        .and_then(|s| sign(&runtime.secret, &s))
        .map_err(|e| Failure::new(FailureKind::Unreachable, format!("signing: {e}")))?;
        headers.push((HEADER_KEY_ID.to_owned(), runtime.key_id.clone()));
        headers.push((HEADER_TIMESTAMP.to_owned(), sent.timestamp.clone()));
        headers.push((HEADER_NONCE.to_owned(), sent.nonce.clone()));
        headers.push((HEADER_SIGNATURE.to_owned(), signature));
        Some(sent)
    } else {
        None
    };
    let request = TransportRequest {
        method: options.method.clone(),
        tls: runtime.endpoint.tls,
        host: runtime.endpoint.host.clone(),
        port: runtime.endpoint.port,
        path: options.path.to_owned(),
        headers,
        body,
        max_body_bytes: options.max_response_bytes,
        max_error_body_bytes: MAX_ERROR_BODY_BYTES,
    };
    let stop = async {
        match cancel {
            Some(cancel) => race(clock.sleep_until(options.deadline), cancel.cancelled()).await,
            None => {
                clock.sleep_until(options.deadline).await;
                Either::Left(())
            }
        }
    };
    let response = match race(stop, runtime.transport.send(request)).await {
        Either::Left(Either::Left(())) => {
            return Err(Failure::new(FailureKind::Timeout, "deadline elapsed"));
        }
        Either::Left(Either::Right(())) => {
            return Err(Failure::new(FailureKind::Cancelled, "aborted by caller"));
        }
        Either::Right(Err(error)) => {
            return Err(Failure::new(FailureKind::Unreachable, error.detail));
        }
        Either::Right(Ok(response)) => response,
    };
    if response.status != 200 {
        let mut failure =
            Failure::new(FailureKind::HttpStatus, format!("HTTP {}", response.status));
        failure.status = Some(response.status);
        if let (Some(sent), Some(body)) = (&sent, &response.body) {
            let problem =
                response_mac_problem(runtime, &method, options.path, sent, &response, body);
            if problem.is_none() {
                failure.runtime_error = error_code(body);
                failure.detail = match &failure.runtime_error {
                    Some(code) => format!("{} (authenticated: {code})", failure.detail),
                    None => format!("{} (authenticated)", failure.detail),
                };
            } else {
                failure.detail = format!("{} (not authenticated)", failure.detail);
            }
        }
        return Err(failure);
    }
    let Some(body) = response.body.clone() else {
        return Err(Failure::new(
            FailureKind::ResponseTooLarge,
            format!("response over {} bytes", options.max_response_bytes),
        ));
    };
    if let Some(sent) = &sent
        && let Some(problem) =
            response_mac_problem(runtime, &method, options.path, sent, &response, &body)
    {
        let mut failure = Failure::new(FailureKind::UnauthenticatedResponse, problem);
        failure.status = Some(200);
        return Err(failure);
    }
    let attestation = sent
        .and_then(|_| single_header(&response.headers, ATTESTATION_HEADER))
        .map(str::to_owned);
    Ok((body, attestation))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_codes() {
        assert_eq!(
            error_code(br#"{"error":"bad_request"}"#).as_deref(),
            Some("bad_request")
        );
        assert_eq!(error_code(br#"{"error":"Bad"}"#), None);
        assert_eq!(error_code(b"nope"), None);
    }

    #[test]
    fn single_headers() {
        let mut headers = http::HeaderMap::new();
        headers.append("a", http::HeaderValue::from_static("1"));
        assert_eq!(single_header(&headers, "a"), Some("1"));
        headers.append("a", http::HeaderValue::from_static("2"));
        assert_eq!(single_header(&headers, "a"), None);
    }
}
