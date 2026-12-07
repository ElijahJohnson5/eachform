//! The relay's calls to the control plane's Studio API (`{url}/api/v1/studio/...`): the broker
//! token for the session exchange, a single-use session token for everything else, JSON bodies,
//! a deadline on the SDK's clock and a response size limit. Plain `http` only to `127.0.0.1` or
//! `[::1]`; `https` is TLS 1.3 with X25519MLKEM768 only (ADR-0010), as the runtime client.

use std::path::PathBuf;
use std::sync::Arc;

use bytes::Bytes;
use serde_json::{Map, Value};

use crate::effects::{Clock, Either, race};
use crate::error::ConfigError;
use crate::runtime::{HyperTransport, Transport, TransportRequest};

/// Each control-plane call (the TS relay's `UPSTREAM_TIMEOUT_MS`).
pub(crate) const CONTROL_PLANE_TIMEOUT_MS: u64 = 5_000;
/// Default answer cap (capabilities, drafts).
pub(crate) const MAX_RESPONSE_BYTES: usize = 16 * 1024;
/// A conversation with its turns and one draft plan.
pub(crate) const MAX_CONVERSATION_BYTES: usize = 512 * 1024;

/// How to reach the control plane's Studio API.
#[derive(Clone)]
pub struct StudioControlPlane {
    /// Management's base URL, e.g. `https://console.example.com` (a path prefix is kept).
    pub url: String,
    /// The Studio broker token issued in the Console (`EACHFORM_STUDIO_BROKER_TOKEN`).
    pub broker_token: String,
    /// PEM CA for an `https` control plane; the OS roots otherwise.
    pub ca_file: Option<PathBuf>,
}

impl std::fmt::Debug for StudioControlPlane {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StudioControlPlane")
            .field("url", &self.url)
            .field("broker_token", &"<redacted>")
            .field("ca_file", &self.ca_file)
            .finish()
    }
}

/// A control-plane answer: status and body (`None`: over the cap).
#[derive(Debug)]
pub(crate) struct Answer {
    pub(crate) status: u16,
    pub(crate) body: Option<Bytes>,
}

impl Answer {
    pub(crate) fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// The body as a JSON object, if it is one.
    pub(crate) fn object(&self) -> Option<Map<String, Value>> {
        let bytes = self.body.as_ref()?;
        let text = std::str::from_utf8(bytes).ok()?;
        match serde_json::from_str::<Value>(text).ok()? {
            Value::Object(object) => Some(object),
            _ => None,
        }
    }
}

/// The resolved control plane.
pub(crate) struct ControlPlane {
    tls: bool,
    host: String,
    port: u16,
    prefix: String,
    broker_token: String,
    transport: Arc<dyn Transport>,
}

impl std::fmt::Debug for ControlPlane {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ControlPlane")
            .field("host", &self.host)
            .field("port", &self.port)
            .finish_non_exhaustive()
    }
}

fn invalid() -> ConfigError {
    ConfigError::new("Invalid Studio origin or control plane configuration")
}

impl ControlPlane {
    pub(crate) fn resolve(
        config: &StudioControlPlane,
        transport: Option<Arc<dyn Transport>>,
    ) -> Result<Self, ConfigError> {
        let (tls, rest) = if let Some(rest) = config.url.strip_prefix("https://") {
            (true, rest)
        } else if let Some(rest) = config.url.strip_prefix("http://") {
            (false, rest)
        } else {
            return Err(invalid());
        };
        if rest.contains(['@', '?', '#', ' ', '\\']) {
            return Err(invalid());
        }
        let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
        let (host, port) = match authority.strip_prefix('[') {
            Some(bracketed) => {
                let (host, after) = bracketed.split_once(']').ok_or_else(invalid)?;
                let port = match after.strip_prefix(':') {
                    Some(port) => port.parse::<u16>().map_err(|_| invalid())?,
                    None if after.is_empty() => default_port(tls),
                    None => return Err(invalid()),
                };
                (format!("[{host}]"), port)
            }
            None => match authority.split_once(':') {
                Some((host, port)) => (host.to_owned(), port.parse().map_err(|_| invalid())?),
                None => (authority.to_owned(), default_port(tls)),
            },
        };
        let host = host.to_ascii_lowercase();
        let valid_host = !host.is_empty()
            && host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-.:[]".contains(&b));
        let loopback = host == "127.0.0.1" || host == "[::1]";
        if !valid_host
            || (!tls && !loopback)
            || !super::patterns::is_bearer(&config.broker_token)
            || (config.ca_file.is_some() && !tls)
        {
            return Err(invalid());
        }
        let transport = match transport {
            Some(transport) => transport,
            None => Arc::new(HyperTransport::new(tls, config.ca_file.as_deref())?),
        };
        Ok(Self {
            tls,
            host: host
                .trim_start_matches('[')
                .trim_end_matches(']')
                .to_owned(),
            port,
            prefix: format!("{}/api/v1/studio", path.trim_end_matches('/')),
            broker_token: config.broker_token.clone(),
            transport,
        })
    }

    pub(crate) fn broker_token(&self) -> &str {
        &self.broker_token
    }

    /// One call with `token`; `Err` when the control plane could not be reached in time.
    pub(crate) async fn send(&self, clock: &dyn Clock, call: Call<'_>) -> Result<Answer, String> {
        let mut headers = vec![
            ("accept".to_owned(), "application/json".to_owned()),
            ("authorization".to_owned(), format!("Bearer {}", call.token)),
        ];
        let body = match call.payload {
            Some(payload) => {
                headers.push(("content-type".to_owned(), "application/json".to_owned()));
                Bytes::from(serde_json::to_vec(payload).map_err(|e| e.to_string())?)
            }
            None => Bytes::new(),
        };
        let request = TransportRequest {
            method: call.method,
            tls: self.tls,
            host: self.host.clone(),
            port: self.port,
            path: format!("{}/{}", self.prefix, call.path),
            headers,
            body,
            max_body_bytes: call.max_bytes,
            max_error_body_bytes: call.max_bytes,
        };
        let deadline = clock.deadline_ms() + CONTROL_PLANE_TIMEOUT_MS;
        match race(clock.sleep_until(deadline), self.transport.send(request)).await {
            Either::Left(()) => Err("control plane timeout".to_owned()),
            Either::Right(Err(error)) => Err(error.detail),
            Either::Right(Ok(response)) => Ok(Answer {
                status: response.status,
                body: response.body,
            }),
        }
    }
}

const fn default_port(tls: bool) -> u16 {
    if tls { 443 } else { 80 }
}

/// One control-plane call.
#[derive(Debug)]
pub(crate) struct Call<'a> {
    pub(crate) method: http::Method,
    /// Below `/api/v1/studio/`.
    pub(crate) path: &'a str,
    pub(crate) token: &'a str,
    pub(crate) payload: Option<&'a Value>,
    pub(crate) max_bytes: usize,
}

impl<'a> Call<'a> {
    pub(crate) fn get(path: &'a str, token: &'a str) -> Self {
        Self {
            method: http::Method::GET,
            path,
            token,
            payload: None,
            max_bytes: MAX_CONVERSATION_BYTES,
        }
    }

    pub(crate) fn post(path: &'a str, token: &'a str, payload: &'a Value) -> Self {
        Self {
            method: http::Method::POST,
            path,
            token,
            payload: Some(payload),
            max_bytes: MAX_CONVERSATION_BYTES,
        }
    }

    pub(crate) fn capped(mut self, max_bytes: usize) -> Self {
        self.max_bytes = max_bytes;
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resolve(url: &str) -> Result<ControlPlane, ConfigError> {
        ControlPlane::resolve(
            &StudioControlPlane {
                url: url.to_owned(),
                broker_token: "broker.token-1".to_owned(),
                ca_file: None,
            },
            None,
        )
    }

    #[test]
    fn plain_http_only_to_loopback_and_paths_are_kept() {
        let plane = resolve("http://127.0.0.1:8000/mgmt/").map_err(|e| e.to_string());
        assert_eq!(
            plane.map(|p| (p.host, p.port, p.prefix)),
            Ok((
                "127.0.0.1".to_owned(),
                8000,
                "/mgmt/api/v1/studio".to_owned()
            ))
        );
        assert!(resolve("http://[::1]:9").is_ok());
        assert!(resolve("http://localhost:8000").is_err());
        assert!(resolve("http://10.0.0.1").is_err());
        assert!(resolve("http://u:p@127.0.0.1").is_err());
        assert!(resolve("http://127.0.0.1/?x").is_err());
    }
}
