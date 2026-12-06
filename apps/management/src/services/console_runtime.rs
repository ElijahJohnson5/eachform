//! The Console's signed client of its own runtime (DF-1 spike; plan §4.2). It mirrors the TS
//! SDK's `runtime-client.ts`: every call is signed with the runtime key (`eachform_protocol::
//! signing`), and a response is used only when its `x-eachform-response-signature` verifies over
//! the status and the exact body bytes, bound to this request. Nothing is parsed before that.
//! Every failure is a [`RuntimeFailure`] the caller maps to "render the default" (fail closed).

use eachform_protocol::signing::{
    self, HEADER_KEY_ID, HEADER_NONCE, HEADER_RESPONSE_SIGNATURE, HEADER_SIGNATURE, HEADER_TIMESTAMP, ResponseKey,
    ResponseSigningInput,
};
use laravel::http::client::{Client, Error as ClientError, reqwest};
use laravel::str;
use laravel::stream::TryStreamExt;
use laravel::task;
use laravel::time::ToSpan;

use crate::config::console_features::ConsoleFeatures;
use crate::support::errors::RegistryError;

/// Why a runtime call gave no usable body. Logged, never shown to browsers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuntimeFailure {
    /// No complete response before the deadline.
    Timeout,
    /// Refused, reset, DNS, TLS…
    Unreachable(String),
    /// Any status but 200.
    Status(u16),
    /// The body was larger than the document's limit.
    TooLarge,
    /// A 200 whose response MAC is missing or wrong.
    Unauthenticated,
}

/// A validated runtime connection. Built once from config, never from request input.
pub struct ConsoleRuntime {
    origin: String,
    key_id: String,
    secret: Vec<u8>,
    response_key: ResponseKey,
    timeout_ms: i64,
    http: Client,
}

impl std::fmt::Debug for ConsoleRuntime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConsoleRuntime")
            .field("origin", &self.origin)
            .field("key_id", &self.key_id)
            .finish_non_exhaustive()
    }
}

const NOT_CONFIGURED: &str =
    "The Console's runtime is not configured (EACHFORM_CONSOLE_RUNTIME_URL, _KEY_ID, _SECRET).";

/// The runtime from config; an error names the setting, never the secret.
pub fn from_config(config: &ConsoleFeatures) -> laravel::Result<ConsoleRuntime> {
    let (Some(url), Some(key_id), Some(secret)) = (
        config.runtime_url.as_deref(),
        config.runtime_key_id.as_deref(),
        config.runtime_secret.as_deref(),
    ) else {
        return Err(RegistryError::Unavailable(NOT_CONFIGURED).into());
    };
    let origin = loopback_origin(url).ok_or_else(|| {
        RegistryError::invalid(
            "EACHFORM_CONSOLE_RUNTIME_URL must be a plain http origin on a loopback host, e.g. http://127.0.0.1:7172 (DF-1 spike: no TLS yet).",
        )
    })?;
    if !signing::is_key_id(key_id) {
        return Err(RegistryError::invalid(
            "EACHFORM_CONSOLE_RUNTIME_KEY_ID must match ^[a-z0-9-]{1,32}$.",
        ));
    }
    let secret = decode_hex(secret)
        .ok_or_else(|| RegistryError::invalid("EACHFORM_CONSOLE_RUNTIME_SECRET must be lower-case hex."))?;
    let response_key = ResponseKey::derive(&secret)
        .map_err(|_| RegistryError::invalid("EACHFORM_CONSOLE_RUNTIME_SECRET must be at least 32 bytes."))?;
    Ok(ConsoleRuntime {
        origin,
        key_id: key_id.to_owned(),
        secret,
        response_key,
        timeout_ms: i64::try_from(config.runtime_timeout_ms)
            .unwrap_or(1000)
            .clamp(1, 10_000),
        // A redirect would be a request we did not sign: never follow one.
        http: Client::new().configure_transport(|transport| transport.redirect(reqwest::redirect::Policy::none())),
    })
}

/// `http://<loopback>[:port]`, exactly, or `None`.
fn loopback_origin(url: &str) -> Option<String> {
    let rest = url.strip_prefix("http://")?.trim_end_matches('/');
    let host = match rest.rsplit_once(':') {
        Some((host, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => host,
        _ => rest,
    };
    let loopback = host == "localhost"
        || host == "[::1]"
        || host
            .strip_prefix("127.")
            .is_some_and(|tail| tail.split('.').count() == 3 && tail.split('.').all(|part| part.parse::<u8>().is_ok()));
    (loopback && !rest.contains(['/', '?', '#', '@'])).then(|| format!("http://{rest}"))
}

fn decode_hex(hex: &str) -> Option<Vec<u8>> {
    if !hex.len().is_multiple_of(2) || !hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    (0..hex.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(hex.get(at..at + 2)?, 16).ok())
        .collect()
}

/// 32 lower-case hex characters from the OS CSPRNG (via `str::random`), for nonces and trace ids.
pub fn random_hex32() -> String {
    let mut hex = signing::body_sha256_hex(str::random(44).as_bytes());
    hex.truncate(32);
    hex
}

impl ConsoleRuntime {
    /// `POST path` with `body`, signed. Returns the body only when the runtime's response MAC
    /// verifies; at most `max_bytes` are read.
    pub async fn post_signed(&self, path: &str, body: Vec<u8>, max_bytes: usize) -> Result<Vec<u8>, RuntimeFailure> {
        let deadline = self.timeout_ms.milliseconds();
        match task::timeout(deadline, self.call(path, body, max_bytes)).await {
            Ok(result) => result,
            Err(_) => Err(RuntimeFailure::Timeout),
        }
    }

    async fn call(&self, path: &str, body: Vec<u8>, max_bytes: usize) -> Result<Vec<u8>, RuntimeFailure> {
        let timestamp = laravel::now().timestamp().as_millisecond().to_string();
        let nonce = random_hex32();
        let body_sha = signing::body_sha256_hex(&body);
        let unsigned = || RuntimeFailure::Unreachable("request could not be signed".to_owned());
        let to_sign = signing::signing_string("POST", path, &timestamp, &nonce, &body_sha).map_err(|_| unsigned())?;
        let signature = signing::sign(&self.secret, &to_sign).map_err(|_| unsigned())?;

        let response = self
            .http
            .post(format!("{}{path}", self.origin))
            .header(HEADER_KEY_ID, &self.key_id)
            .header(HEADER_TIMESTAMP, &timestamp)
            .header(HEADER_NONCE, &nonce)
            .header(HEADER_SIGNATURE, &signature)
            .body(body, "application/json")
            .stream()
            .await
            .map_err(|error| match error {
                ClientError::Connection(error) if error.is_timeout() => RuntimeFailure::Timeout,
                other => RuntimeFailure::Unreachable(other.to_string()),
            })?;
        let status = response.status().as_u16();
        let mac = response.header(HEADER_RESPONSE_SIGNATURE).map(str::to_owned);
        let mut received = Vec::new();
        let mut chunks = response.chunks();
        while let Some(chunk) = chunks
            .try_next()
            .await
            .map_err(|error| RuntimeFailure::Unreachable(error.to_string()))?
        {
            if received.len() + chunk.len() > max_bytes {
                return Err(RuntimeFailure::TooLarge);
            }
            received.extend_from_slice(&chunk);
        }

        let response_sha = signing::body_sha256_hex(&received);
        let input = ResponseSigningInput {
            key_id: &self.key_id,
            status,
            method: "POST",
            path,
            timestamp: &timestamp,
            nonce: &nonce,
            request_body_sha256: &body_sha,
            response_body_sha256: &response_sha,
        };
        let verified = input
            .signing_string()
            .is_ok_and(|to_sign| signing::verify_response(&self.response_key, &to_sign, mac.as_deref()));
        if status != 200 {
            return Err(RuntimeFailure::Status(status));
        }
        if !verified {
            return Err(RuntimeFailure::Unauthenticated);
        }
        Ok(received)
    }
}

/// The runtime service, built once (see `app.rs`).
pub async fn resolve() -> laravel::Result<laravel::container::Inject<ConsoleRuntime>> {
    laravel::resolve::<ConsoleRuntime>().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_http_loopback_origins() {
        assert_eq!(
            loopback_origin("http://127.0.0.1:7172").as_deref(),
            Some("http://127.0.0.1:7172")
        );
        assert_eq!(
            loopback_origin("http://localhost:7172/").as_deref(),
            Some("http://localhost:7172")
        );
        assert_eq!(
            loopback_origin("http://[::1]:7172").as_deref(),
            Some("http://[::1]:7172")
        );
        for refused in [
            "https://127.0.0.1:7172",
            "http://10.0.0.1:7172",
            "http://127.0.0.1.evil.test",
            "http://127.0.0.1:7172/v1",
            "http://user@127.0.0.1:7172",
            "http://runtime:7172",
        ] {
            assert_eq!(loopback_origin(refused), None, "{refused}");
        }
    }

    #[test]
    fn nonces_are_32_lower_hex() {
        let nonce = random_hex32();
        assert_eq!(nonce.len(), 32);
        assert!(nonce.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        assert_ne!(nonce, random_hex32());
    }
}
