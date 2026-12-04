//! The control-plane HTTP client: lease, heartbeat, blob upload and completion over HTTP/1.1,
//! plain on loopback or TLS 1.3 with X25519MLKEM768.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use eachform_protocol::{BuildHeartbeatRequest, BuildLeaseRequest, decode};
use http_body_util::{BodyExt as _, Full, Limited};
use hyper::body::Bytes;
use hyper::{Method, Request, header};
use hyper_util::rt::TokioIo;
use serde::Serialize;

use super::lease_loop::Completion;
use super::{
    API_PREFIX, Credential, Endpoint, LEASE_TOKEN_HEADER, Lease, LoopConfig, MAX_RESPONSE_BYTES,
};

/// An HTTP failure.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ClientError {
    /// No connection, TLS failure, broken exchange or timeout: worth retrying.
    #[error("transport: {0}")]
    Transport(String),
    /// The server answered with an unexpected status.
    #[error("status {0}")]
    Status(u16),
    /// The response is not what the API promises.
    #[error("invalid response: {0}")]
    Invalid(String),
}

impl ClientError {
    pub(super) fn retryable(&self) -> bool {
        match self {
            Self::Transport(_) => true,
            Self::Status(status) => *status == 429 || *status >= 500,
            Self::Invalid(_) => false,
        }
    }
}

/// The control-plane HTTP client (one connection per request).
#[derive(Clone)]
pub struct Client {
    endpoint: Endpoint,
    credential: Credential,
    timeout: Duration,
    tls: Option<tokio_rustls::TlsConnector>,
}

impl std::fmt::Debug for Client {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Client")
            .field("endpoint", &self.endpoint)
            .field("tls", &self.tls.is_some())
            .finish_non_exhaustive()
    }
}

impl Client {
    /// A client for `config`.
    ///
    /// # Errors
    ///
    /// The TLS configuration cannot be built (CA file, provider).
    pub fn new(config: &LoopConfig) -> Result<Self, String> {
        let tls = if config.endpoint.tls {
            Some(tls_connector(config.ca_file.as_deref())?)
        } else {
            None
        };
        Ok(Self {
            endpoint: config.endpoint.clone(),
            credential: config.credential.clone(),
            timeout: config.request_timeout,
            tls,
        })
    }

    /// `POST /lease`.
    ///
    /// # Errors
    ///
    /// Transport errors, unexpected statuses, an invalid lease.
    pub async fn lease(&self, worker_id: &str) -> Result<Option<Lease>, ClientError> {
        let body = BuildLeaseRequest {
            worker_id: worker_id.to_owned(),
        };
        let (status, bytes) = self.post_json("/lease", &body).await?;
        match status {
            204 => Ok(None),
            200 => {
                let lease: Lease =
                    decode(&bytes).map_err(|e| ClientError::Invalid(format!("lease: {e}")))?;
                // The schema already requires a UUIDv7; the id becomes a URL path segment.
                if !crate::ids::is_uuid_v7(&lease.build_run_id) {
                    return Err(ClientError::Invalid("buildRunId is not a UUIDv7".into()));
                }
                Ok(Some(lease))
            }
            other => Err(ClientError::Status(other)),
        }
    }

    /// `POST /builds/{id}/heartbeat`. `Ok(false)`: the lease is lost (`409`).
    ///
    /// # Errors
    ///
    /// Transport errors and other unexpected statuses.
    pub async fn heartbeat(&self, build: &str, token: &str) -> Result<bool, ClientError> {
        let (status, _) = self
            .post_json(
                &format!("/builds/{build}/heartbeat"),
                &BuildHeartbeatRequest {
                    lease_token: token.to_owned(),
                },
            )
            .await?;
        match status {
            200 | 204 => Ok(true),
            409 => Ok(false),
            other => Err(ClientError::Status(other)),
        }
    }

    /// `PUT /builds/{id}/blobs/{digest}`.
    ///
    /// # Errors
    ///
    /// Transport errors and unexpected statuses.
    pub async fn put_blob(
        &self,
        build: &str,
        token: &str,
        digest: &str,
        bytes: Bytes,
    ) -> Result<(), ClientError> {
        let (status, _) = self
            .send(
                Method::PUT,
                &format!("/builds/{build}/blobs/{digest}"),
                "application/octet-stream",
                Some(token),
                bytes,
            )
            .await?;
        match status {
            200 | 201 | 204 => Ok(()),
            other => Err(ClientError::Status(other)),
        }
    }

    /// `POST /builds/{id}/complete`. `Ok(false)`: the lease is lost (`409`).
    ///
    /// # Errors
    ///
    /// Transport errors and other unexpected statuses.
    pub async fn complete(&self, build: &str, body: &Completion) -> Result<bool, ClientError> {
        let (status, _) = self
            .post_json(&format!("/builds/{build}/complete"), body)
            .await?;
        match status {
            200 | 204 => Ok(true),
            409 => Ok(false),
            other => Err(ClientError::Status(other)),
        }
    }

    async fn post_json(
        &self,
        path: &str,
        body: &impl Serialize,
    ) -> Result<(u16, Bytes), ClientError> {
        let bytes = serde_json::to_vec(body).map_err(|e| ClientError::Invalid(e.to_string()))?;
        self.send(
            Method::POST,
            path,
            "application/json",
            None,
            Bytes::from(bytes),
        )
        .await
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        content_type: &str,
        lease_token: Option<&str>,
        body: Bytes,
    ) -> Result<(u16, Bytes), ClientError> {
        let transport = |e: &dyn std::fmt::Display| ClientError::Transport(e.to_string());
        let endpoint = &self.endpoint;
        let default_port = if endpoint.tls { 443 } else { 80 };
        let host_header = if endpoint.port == default_port {
            endpoint.host.clone()
        } else if endpoint.host.contains(':') {
            format!("[{}]:{}", endpoint.host, endpoint.port)
        } else {
            format!("{}:{}", endpoint.host, endpoint.port)
        };
        let mut request = Request::builder();
        if let Some(token) = lease_token {
            request = request.header(LEASE_TOKEN_HEADER, token);
        }
        let request = request
            .method(method)
            .uri(format!("{}{API_PREFIX}{path}", endpoint.prefix))
            .header(header::HOST, host_header)
            .header(
                header::AUTHORIZATION,
                format!("Bearer {}", self.credential.0),
            )
            .header(header::CONTENT_TYPE, content_type)
            .header(
                header::USER_AGENT,
                concat!("eachform-build-worker/", env!("CARGO_PKG_VERSION")),
            )
            .header("x-trace-id", trace_id())
            .body(Full::new(body))
            .map_err(|e| transport(&e))?;
        let exchange = async {
            let tcp = tokio::net::TcpStream::connect((endpoint.host.as_str(), endpoint.port))
                .await
                .map_err(|e| transport(&e))?;
            let _ignored = tcp.set_nodelay(true);
            match &self.tls {
                Some(tls) => {
                    let name = rustls::pki_types::ServerName::try_from(endpoint.host.clone())
                        .map_err(|e| transport(&e))?;
                    let stream = tls.connect(name, tcp).await.map_err(|e| transport(&e))?;
                    exchange(TokioIo::new(stream), request).await
                }
                None => exchange(TokioIo::new(tcp), request).await,
            }
        };
        tokio::time::timeout(self.timeout, exchange)
            .await
            .map_err(|_| ClientError::Transport("timed out".into()))?
    }
}

async fn exchange<T>(io: T, request: Request<Full<Bytes>>) -> Result<(u16, Bytes), ClientError>
where
    T: hyper::rt::Read + hyper::rt::Write + Unpin + Send + 'static,
{
    let transport = |e: &dyn std::fmt::Display| ClientError::Transport(e.to_string());
    let (mut sender, connection) = hyper::client::conn::http1::handshake(io)
        .await
        .map_err(|e| transport(&e))?;
    let driver = tokio::spawn(async move {
        let _ignored = connection.await;
    });
    let result = async {
        let response = sender
            .send_request(request)
            .await
            .map_err(|e| transport(&e))?;
        let status = response.status().as_u16();
        let body = Limited::new(response.into_body(), MAX_RESPONSE_BYTES)
            .collect()
            .await
            .map_err(|e| ClientError::Transport(format!("response body: {e}")))?
            .to_bytes();
        Ok((status, body))
    }
    .await;
    driver.abort();
    result
}

/// rustls with aws-lc-rs: TLS 1.3 cipher suites only, X25519MLKEM768 only (ADR-0010).
fn tls_connector(ca_file: Option<&Path>) -> Result<tokio_rustls::TlsConnector, String> {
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
        }
        None => {
            for cert in rustls_native_certs::load_native_certs().certs {
                let _ignored = roots.add(cert);
            }
        }
    }
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(provider))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| format!("TLS: {e}"))?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(tokio_rustls::TlsConnector::from(Arc::new(config)))
}

/// A random W3C trace id.
fn trace_id() -> String {
    crate::sandbox::random_hex(16).unwrap_or_else(|_| "0".repeat(31) + "1")
}
