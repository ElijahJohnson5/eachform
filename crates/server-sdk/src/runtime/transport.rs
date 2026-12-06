//! How bytes reach the runtime. [`HyperTransport`] (the default) opens one HTTP/1.1 connection
//! per call, over TLS 1.3 with X25519MLKEM768 only (ADR-0010) for an `https` runtime. A host may
//! inject its own [`Transport`] (e.g. a pooled client); the SDK still signs every request and
//! verifies every response MAC itself, so a transport cannot forge a decision.

use std::fmt;
use std::path::Path;
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::{BodyExt as _, Full, Limited};
use hyper::body::{Body as _, Incoming};
use hyper_util::rt::TokioIo;

use crate::effects::BoxFuture;
use crate::error::ConfigError;

/// One request to the runtime.
#[derive(Debug, Clone)]
pub struct TransportRequest {
    /// `GET` or `POST`.
    pub method: http::Method,
    /// `https` when true.
    pub tls: bool,
    /// Host name or IP address (no brackets).
    pub host: String,
    /// TCP port.
    pub port: u16,
    /// Path, e.g. `/v1/resolve-slot`.
    pub path: String,
    /// Every header to send, lower-case names.
    pub headers: Vec<(String, String)>,
    /// The body (empty for `GET`).
    pub body: Bytes,
    /// Read at most this many body bytes of a `200`.
    pub max_body_bytes: usize,
    /// Read at most this many body bytes of any other status.
    pub max_error_body_bytes: usize,
}

/// The runtime's answer.
#[derive(Debug, Clone)]
pub struct TransportResponse {
    /// HTTP status.
    pub status: u16,
    /// Response headers.
    pub headers: http::HeaderMap,
    /// The body, or `None` when it is (or declares to be) over the request's limit.
    pub body: Option<Bytes>,
}

/// The runtime could not be reached (connection refused or dropped, TLS failure, bad HTTP).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransportError {
    /// A short reason without secrets.
    pub detail: String,
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.detail)
    }
}

impl std::error::Error for TransportError {}

/// Sends one request. Dropping the future cancels it: the SDK enforces deadlines by racing it
/// against its clock.
pub trait Transport: Send + Sync + fmt::Debug {
    /// Sends `request` and reads the response body within the request's limits.
    fn send(
        &self,
        request: TransportRequest,
    ) -> BoxFuture<'static, Result<TransportResponse, TransportError>>;
}

/// The default transport: hyper's HTTP/1.1 client over Tokio, rustls for `https`.
#[derive(Clone)]
pub struct HyperTransport {
    tls: Option<tokio_rustls::TlsConnector>,
}

impl fmt::Debug for HyperTransport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HyperTransport")
            .field("tls", &self.tls.is_some())
            .finish()
    }
}

impl HyperTransport {
    /// A transport for an `http` (`tls: false`) or `https` runtime; `ca_file` (PEM) replaces the
    /// OS roots.
    ///
    /// # Errors
    ///
    /// The CA file cannot be read or holds no certificate, or TLS cannot be configured.
    pub fn new(tls: bool, ca_file: Option<&Path>) -> Result<Self, ConfigError> {
        let tls = if tls {
            Some(tokio_rustls::TlsConnector::from(Arc::new(
                tls_config(ca_file).map_err(ConfigError::new)?,
            )))
        } else {
            None
        };
        Ok(Self { tls })
    }
}

/// TLS 1.3 only, aws-lc-rs, the X25519MLKEM768 hybrid group only (ADR-0010); the runtime's own
/// control-plane client policy.
fn tls_config(ca_file: Option<&Path>) -> Result<rustls::ClientConfig, String> {
    use rustls::SupportedCipherSuite;
    use rustls::crypto::aws_lc_rs;
    use rustls::pki_types::CertificateDer;
    use rustls::pki_types::pem::PemObject as _;

    let mut provider = aws_lc_rs::default_provider();
    provider
        .cipher_suites
        .retain(|suite| matches!(suite, SupportedCipherSuite::Tls13(_)));
    provider.kx_groups = vec![aws_lc_rs::kx_group::X25519MLKEM768];
    let mut roots = rustls::RootCertStore::empty();
    match ca_file {
        Some(path) => {
            for cert in CertificateDer::pem_file_iter(path).map_err(|e| format!("CA file: {e}"))? {
                let cert = cert.map_err(|e| format!("CA file: {e}"))?;
                roots.add(cert).map_err(|e| format!("CA file: {e}"))?;
            }
            if roots.is_empty() {
                return Err("CA file holds no certificate".into());
            }
        }
        None => {
            for cert in rustls_native_certs::load_native_certs().certs {
                let _ignored = roots.add(cert);
            }
        }
    }
    Ok(
        rustls::ClientConfig::builder_with_provider(Arc::new(provider))
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|e| format!("TLS: {e}"))?
            .with_root_certificates(roots)
            .with_no_client_auth(),
    )
}

fn unreachable(error: &dyn fmt::Display) -> TransportError {
    TransportError {
        detail: error.to_string(),
    }
}

impl Transport for HyperTransport {
    fn send(
        &self,
        request: TransportRequest,
    ) -> BoxFuture<'static, Result<TransportResponse, TransportError>> {
        let tls = self.tls.clone();
        Box::pin(async move {
            if request.tls != tls.is_some() {
                return Err(TransportError {
                    detail: "transport scheme does not match the runtime url".to_owned(),
                });
            }
            let tcp = tokio::net::TcpStream::connect((request.host.as_str(), request.port))
                .await
                .map_err(|e| TransportError {
                    detail: e.kind().to_string(),
                })?;
            let _ignored = tcp.set_nodelay(true);
            match tls {
                Some(tls) => {
                    let name = rustls::pki_types::ServerName::try_from(request.host.clone())
                        .map_err(|e| unreachable(&e))?;
                    let stream = tls.connect(name, tcp).await.map_err(|e| unreachable(&e))?;
                    exchange(TokioIo::new(stream), request).await
                }
                None => exchange(TokioIo::new(tcp), request).await,
            }
        })
    }
}

async fn exchange<T>(io: T, request: TransportRequest) -> Result<TransportResponse, TransportError>
where
    T: hyper::rt::Read + hyper::rt::Write + Unpin + Send + 'static,
{
    let authority = if request.host.contains(':') {
        format!("[{}]:{}", request.host, request.port)
    } else {
        format!("{}:{}", request.host, request.port)
    };
    let mut builder = http::Request::builder()
        .method(request.method.clone())
        .uri(request.path.as_str())
        .header(http::header::HOST, authority);
    for (name, value) in &request.headers {
        builder = builder.header(name.as_str(), value.as_str());
    }
    let outgoing = builder
        .body(Full::new(request.body.clone()))
        .map_err(|e| unreachable(&e))?;
    let (mut sender, connection) = hyper::client::conn::http1::handshake(io)
        .await
        .map_err(|e| unreachable(&e))?;
    let driver = tokio::spawn(async move {
        let _ignored = connection.await;
    });
    let result = async {
        let response: http::Response<Incoming> = sender
            .send_request(outgoing)
            .await
            .map_err(|e| unreachable(&e))?;
        let status = response.status().as_u16();
        let limit = if status == 200 {
            request.max_body_bytes
        } else {
            request.max_error_body_bytes
        };
        let (parts, body) = response.into_parts();
        let declared_over = body
            .size_hint()
            .exact()
            .is_some_and(|length| length > limit as u64);
        let body = if declared_over {
            None
        } else {
            match Limited::new(body, limit).collect().await {
                Ok(collected) => Some(collected.to_bytes()),
                Err(error)
                    if error
                        .downcast_ref::<http_body_util::LengthLimitError>()
                        .is_some() =>
                {
                    None
                }
                Err(error) => return Err(unreachable(&error)),
            }
        };
        Ok(TransportResponse {
            status,
            headers: parts.headers,
            body,
        })
    }
    .await;
    driver.abort();
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tls_is_1_3_with_the_hybrid_group_only() {
        let config = tls_config(None);
        let Ok(config) = config else {
            panic!("no TLS config");
        };
        let provider = config.crypto_provider();
        assert_eq!(provider.kx_groups.len(), 1);
        assert!(
            provider
                .cipher_suites
                .iter()
                .all(|s| matches!(s, rustls::SupportedCipherSuite::Tls13(_)))
        );
    }
}
