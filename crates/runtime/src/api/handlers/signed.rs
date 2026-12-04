//! Request signatures and response seals (`protocol/README.md`, "Signed responses").

use eachform_protocol::signing::{self, SigningError};
use http_body_util::{BodyExt, Full};
use hyper::header::{HeaderMap, HeaderValue};
use hyper::{Response, StatusCode};

use super::{ResponseBody, now_ms};
use crate::api::auth::Keys;
use crate::api::replay;

/// The four signature headers, checked for shape, key and clock skew (no body needed).
pub(super) struct SignatureHeaders {
    pub(super) key_id: String,
    pub(super) timestamp: String,
    pub(super) timestamp_ms: u64,
    pub(super) nonce: String,
    pub(super) signature: String,
}

impl SignatureHeaders {
    /// Step 1 to 3 of the canonical order: every header present once and matching its pattern,
    /// a known key, a fresh timestamp (within the skew and not before the runtime started). The
    /// field patterns are the protocol's: the method, path, timestamp and nonce are checked by
    /// building a string to sign with the empty body's hash, before the body is read (the
    /// signature header's own shape is checked by [`signing::verify`]).
    pub(super) fn from(
        method: &str,
        path: &str,
        headers: &HeaderMap,
        keys: &Keys,
        freshness: &replay::Freshness,
    ) -> Result<Self, &'static str> {
        let key_id = single(headers, signing::HEADER_KEY_ID)?;
        let timestamp = single(headers, signing::HEADER_TIMESTAMP)?;
        let nonce = single(headers, signing::HEADER_NONCE)?;
        let signature = single(headers, signing::HEADER_SIGNATURE)?;
        let empty_body = signing::body_sha256_hex(b"");
        match signing::signing_string(method, path, timestamp, nonce, &empty_body) {
            Ok(_) => {}
            Err(SigningError::Nonce) => return Err("malformed nonce"),
            Err(SigningError::Timestamp) => return Err("malformed timestamp"),
            Err(_) => return Err("unsignable request"),
        }
        if !signing::is_key_id(key_id) || !keys.contains(key_id) {
            return Err("unknown key");
        }
        let timestamp_ms =
            signing::parse_timestamp(timestamp).map_err(|_| "malformed timestamp")?;
        freshness.check(timestamp_ms, now_ms())?;
        Ok(Self {
            key_id: key_id.to_owned(),
            timestamp: timestamp.to_owned(),
            timestamp_ms,
            nonce: nonce.to_owned(),
            signature: signature.to_owned(),
        })
    }
}

/// The verified request a response answers, for the response MAC (`protocol/README.md`,
/// "Signed responses"). Exists only once the request signature has verified.
pub(super) struct ResponseSeal {
    pub(super) key_id: String,
    pub(super) method: String,
    pub(super) path: String,
    pub(super) timestamp: String,
    pub(super) nonce: String,
    pub(super) request_body_sha256: String,
}

impl ResponseSeal {
    /// Adds `x-eachform-key-id` and `x-eachform-response-signature` over the status and the exact
    /// body bytes that are sent. A 401 (a replayed nonce) is never MACed. If the MAC cannot be
    /// computed (impossible for fields that verified), the response goes out without it and the
    /// SDK fails closed.
    pub(super) async fn apply(
        self,
        keys: &Keys,
        response: Response<ResponseBody>,
    ) -> Response<ResponseBody> {
        if response.status() == StatusCode::UNAUTHORIZED {
            return response;
        }
        let (mut parts, body) = response.into_parts();
        let bytes = match body.collect().await {
            Ok(collected) => collected.to_bytes(),
            Err(never) => match never {},
        };
        let response_body_sha256 = signing::body_sha256_hex(&bytes);
        let input = signing::ResponseSigningInput {
            key_id: &self.key_id,
            status: parts.status.as_u16(),
            method: &self.method,
            path: &self.path,
            timestamp: &self.timestamp,
            nonce: &self.nonce,
            request_body_sha256: &self.request_body_sha256,
            response_body_sha256: &response_body_sha256,
        };
        let signature = input
            .signing_string()
            .ok()
            .and_then(|input| keys.sign_response(&self.key_id, &input))
            .and_then(|signature| HeaderValue::from_str(&signature).ok());
        match (signature, HeaderValue::from_str(&self.key_id)) {
            (Some(signature), Ok(key_id)) => {
                parts.headers.insert(signing::HEADER_KEY_ID, key_id);
                parts
                    .headers
                    .insert(signing::HEADER_RESPONSE_SIGNATURE, signature);
            }
            _ => tracing::error!("response could not be signed; sending it without a MAC"),
        }
        Response::from_parts(parts, Full::new(bytes))
    }
}

/// Exactly one visible-ASCII value of `name`.
fn single<'a>(headers: &'a HeaderMap, name: &str) -> Result<&'a str, &'static str> {
    let mut values = headers.get_all(name).iter();
    match (values.next(), values.next()) {
        (Some(value), None) => value.to_str().map_err(|_| "malformed signature header"),
        (None, _) => Err("missing signature header"),
        (Some(_), Some(_)) => Err("repeated signature header"),
    }
}
