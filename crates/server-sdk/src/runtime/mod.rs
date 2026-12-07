//! The runtime's private API: configuration, the transport and signed calls.

mod call;
mod transport;

use std::fmt;
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::Arc;

use eachform_protocol::attestation::AttestationKey;
use eachform_protocol::signing::{ResponseKey, is_key_id, parse_runtime_keys};

pub(crate) use call::{CallOptions, Failure, FailureKind, call_runtime, call_runtime_attested};
pub use transport::{
    HyperTransport, Transport, TransportError, TransportRequest, TransportResponse,
};

use crate::error::ConfigError;

/// How to reach the runtime sidecar.
#[derive(Clone)]
pub struct RuntimeConfig {
    /// Origin only, e.g. `http://127.0.0.1:8787` or `https://runtime.internal`.
    pub url: String,
    /// The key id the runtime knows this SDK's secret under (`^[a-z0-9-]{1,32}$`).
    pub key_id: String,
    /// The shared secret as lower-case hex, at least 32 bytes (as in `EACHFORM_RUNTIME_KEYS`).
    pub secret: String,
    /// Allow plain `http` to a host that is not loopback (a private network you trust). Guard
    /// inputs then travel unencrypted.
    pub allow_insecure_remote: bool,
    /// PEM file of the CA that signs an `https` runtime's certificate; the OS roots otherwise.
    pub ca_file: Option<PathBuf>,
}

impl RuntimeConfig {
    /// A runtime at `url` with this key.
    pub fn new(
        url: impl Into<String>,
        key_id: impl Into<String>,
        secret: impl Into<String>,
    ) -> Self {
        Self {
            url: url.into(),
            key_id: key_id.into(),
            secret: secret.into(),
            allow_insecure_remote: false,
            ca_file: None,
        }
    }
}

impl fmt::Debug for RuntimeConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RuntimeConfig")
            .field("url", &self.url)
            .field("key_id", &self.key_id)
            .field("secret", &"<redacted>")
            .field("allow_insecure_remote", &self.allow_insecure_remote)
            .field("ca_file", &self.ca_file)
            .finish()
    }
}

/// Where the runtime is: scheme, host and port.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Endpoint {
    pub(crate) tls: bool,
    pub(crate) host: String,
    pub(crate) port: u16,
}

/// A validated runtime configuration with its derived keys.
pub(crate) struct ResolvedRuntime {
    pub(crate) endpoint: Endpoint,
    pub(crate) key_id: String,
    pub(crate) secret: Vec<u8>,
    pub(crate) response_key: ResponseKey,
    /// Verifies the runtime's attestations (ADR-0021).
    pub(crate) attestation_key: AttestationKey,
    pub(crate) transport: Arc<dyn Transport>,
}

impl fmt::Debug for ResolvedRuntime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResolvedRuntime")
            .field("endpoint", &self.endpoint)
            .field("key_id", &self.key_id)
            .finish_non_exhaustive()
    }
}

fn is_loopback(host: &str) -> bool {
    host == "localhost"
        || host == "::1"
        || host.parse::<Ipv4Addr>().is_ok_and(|ip| ip.is_loopback())
}

/// Parses an origin (`http(s)://host[:port]`, optionally with a trailing `/`).
fn parse_origin(url: &str) -> Result<Endpoint, ConfigError> {
    let bad = || ConfigError::new("runtime.url must be an origin without path, query or fragment");
    let (tls, rest) = if let Some(rest) = url.strip_prefix("https://") {
        (true, rest)
    } else if let Some(rest) = url.strip_prefix("http://") {
        (false, rest)
    } else {
        return Err(ConfigError::new("runtime.url must use http or https"));
    };
    if rest.contains('@') {
        return Err(ConfigError::new("runtime.url must not contain credentials"));
    }
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    if authority.contains(['/', '?', '#', ' ', '\\']) {
        return Err(bad());
    }
    let default_port = if tls { 443 } else { 80 };
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let (host, after) = bracketed.split_once(']').ok_or_else(bad)?;
        let port = match after.strip_prefix(':') {
            Some(port) => port.parse::<u16>().map_err(|_| bad())?,
            None if after.is_empty() => default_port,
            None => return Err(bad()),
        };
        (host, port)
    } else {
        match authority.split_once(':') {
            Some((host, port)) => (host, port.parse::<u16>().map_err(|_| bad())?),
            None => (authority, default_port),
        }
    };
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-.:".contains(&b))
    {
        return Err(ConfigError::new("runtime.url is not a valid URL"));
    }
    Ok(Endpoint {
        tls,
        host: host.to_ascii_lowercase(),
        port,
    })
}

/// Validates `config` and derives its keys. `transport` replaces the default hyper transport.
pub(crate) fn resolve_runtime(
    config: &RuntimeConfig,
    transport: Option<Arc<dyn Transport>>,
) -> Result<ResolvedRuntime, ConfigError> {
    let endpoint = parse_origin(&config.url)?;
    if !endpoint.tls && !is_loopback(&endpoint.host) && !config.allow_insecure_remote {
        return Err(ConfigError::new(
            "runtime.url uses plain http to a host that is not loopback; guard inputs would travel \
             unencrypted. Use a loopback address, or set allow_insecure_remote for a private \
             network you trust",
        ));
    }
    if !is_key_id(&config.key_id) {
        return Err(ConfigError::new(
            "runtime.keyId must match ^[a-z0-9-]{1,32}$",
        ));
    }
    if config.ca_file.is_some() && !endpoint.tls {
        return Err(ConfigError::new(
            "runtime.ca_file needs an https runtime.url",
        ));
    }
    let secret = parse_runtime_keys(&format!("{}:{}", config.key_id, config.secret))
        .ok()
        .and_then(|mut keys| keys.remove(&config.key_id))
        .ok_or_else(|| {
            ConfigError::new("runtime.secret must be lowercase hex of at least 32 bytes")
        })?;
    let response_key = ResponseKey::derive(&secret)
        .map_err(|_| ConfigError::new("runtime.secret must be at least 32 bytes"))?;
    let attestation_key = AttestationKey::derive(&secret)
        .map_err(|_| ConfigError::new("runtime.secret must be at least 32 bytes"))?;
    let transport = match transport {
        Some(transport) => transport,
        None => Arc::new(HyperTransport::new(
            endpoint.tls,
            config.ca_file.as_deref(),
        )?),
    };
    Ok(ResolvedRuntime {
        endpoint,
        key_id: config.key_id.clone(),
        secret,
        response_key,
        attestation_key,
        transport,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

    fn resolve(url: &str) -> Result<Endpoint, String> {
        resolve_runtime(&RuntimeConfig::new(url, "k-1", SECRET), None)
            .map(|r| r.endpoint)
            .map_err(|e| e.to_string())
    }

    #[test]
    fn plain_http_is_loopback_only() {
        assert!(resolve("http://127.0.0.1:8787").is_ok());
        assert!(resolve("http://localhost:1/").is_ok());
        assert!(resolve("http://[::1]:9").is_ok());
        assert!(resolve("http://10.0.0.1:80").is_err());
        assert!(resolve("http://127.0.0.1:8787/v1").is_err());
        assert!(resolve("http://u:p@127.0.0.1").is_err());
        assert!(resolve("ftp://127.0.0.1").is_err());
    }

    #[test]
    fn secrets_and_key_ids_are_checked() {
        let short = RuntimeConfig::new("http://127.0.0.1:1", "k", "00ff");
        assert!(resolve_runtime(&short, None).is_err());
        let upper = RuntimeConfig::new("http://127.0.0.1:1", "K", SECRET);
        assert!(resolve_runtime(&upper, None).is_err());
        assert!(!format!("{:?}", RuntimeConfig::new("x", "k", SECRET)).contains(SECRET));
    }
}
