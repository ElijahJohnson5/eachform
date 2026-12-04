//! The control-plane client (`/api/v1/runtime/*`, `docs/phase3/management.md`).
//!
//! | Request                                  | Answer                                                         |
//! | ---------------------------------------- | -------------------------------------------------------------- |
//! | `GET /api/v1/runtime/snapshots/latest`   | `200` `runtime-sync-response` + `ETag`, `304` on `If-None-Match`, `404` |
//! | `GET /api/v1/runtime/artifacts/{digest}` | `200` `signed-envelope` (`adaptive/artifact`), `404`           |
//! | `GET /api/v1/runtime/blobs/{digest}`     | `200` the bytes, `404`                                         |
//! | `POST /api/v1/runtime/ack`               | `204` (`runtime-ack` body)                                     |
//!
//! Every request carries `Authorization: Bearer <runtime credential>` (read from a file, never
//! logged) and a fresh `x-trace-id`. Bodies are bounded by the protocol document's byte limit
//! (blobs by the size their artifact declares) and every exchange by a timeout. One connection
//! per request.
//!
//! **Transport.** `http://` only to a loopback host unless `allow_plain_http` (a private network
//! in development); `https://` uses rustls with aws-lc-rs, TLS 1.3 only and the X25519MLKEM768
//! group (ADR-0010), trusting the system roots or a given CA file. Integrity and authenticity of
//! what is fetched come from SLH-DSA signatures and digests, not from the transport.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use eachform_protocol::Document;
use http_body_util::{BodyExt as _, Full, Limited};
use hyper::body::{Body, Bytes, Incoming};
use hyper::{Method, Request, Response, header};
use hyper_util::rt::TokioIo;

/// API prefix of the runtime endpoints.
const API_PREFIX: &str = "/api/v1/runtime";
/// Longest credential.
const MAX_CREDENTIAL_BYTES: usize = 4096;

/// An HTTP failure.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ClientError {
    /// No connection, TLS failure, broken exchange, truncated body or timeout.
    #[error("transport: {0}")]
    Transport(String),
    /// The server answered with an unexpected status.
    #[error("status {0}")]
    Status(u16),
    /// The response is larger than allowed.
    #[error("response larger than {0} bytes")]
    TooLarge(usize),
}

/// The bearer credential (never printed).
#[derive(Clone)]
struct Credential(String);

impl std::fmt::Debug for Credential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Credential(<redacted>)")
    }
}

/// A parsed control-plane URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Endpoint {
    tls: bool,
    host: String,
    port: u16,
    /// Path prefix without a trailing slash (`""` for none).
    prefix: String,
}

/// What `snapshots/latest` answered.
#[derive(Debug)]
pub enum Latest {
    /// `304`: the snapshot named in `If-None-Match` is still the newest.
    NotModified,
    /// `404`: the environment has no snapshot yet.
    None,
    /// `200`: the sync response bytes.
    Body(Bytes),
}

/// The control-plane HTTP client.
#[derive(Clone)]
pub struct Client {
    endpoint: Endpoint,
    credential: Credential,
    timeout: Duration,
    download_timeout: Duration,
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

/// How to reach the control plane.
#[derive(Debug, Clone)]
pub struct ClientOptions<'a> {
    /// `http(s)://host[:port][/prefix]`.
    pub url: &'a str,
    /// File holding the bearer credential.
    pub credential_file: &'a Path,
    /// Allow `http://` to a non-loopback host (development only).
    pub allow_plain_http: bool,
    /// PEM CA bundle for `https` instead of the system roots.
    pub ca_file: Option<&'a Path>,
    /// Timeout of one exchange (sync, artifact, ack).
    pub timeout: Duration,
    /// Timeout of one blob download.
    pub download_timeout: Duration,
}

impl Client {
    /// Parses the URL, reads the credential and builds the TLS configuration.
    ///
    /// # Errors
    ///
    /// A malformed URL, plain `http` to a non-loopback host without `allow_plain_http`, an
    /// unreadable or malformed credential file, or an unusable CA file.
    pub fn new(options: &ClientOptions<'_>) -> Result<Self, String> {
        let endpoint = parse_url(options.url)?;
        if !endpoint.tls && !is_loopback(&endpoint.host) && !options.allow_plain_http {
            return Err(format!(
                "plain http is only allowed to a loopback host, got `{}` (use https or --allow-plain-http)",
                endpoint.host
            ));
        }
        let credential = read_credential(options.credential_file)?;
        let tls = if endpoint.tls {
            Some(tls_connector(options.ca_file)?)
        } else {
            None
        };
        Ok(Self {
            endpoint,
            credential: Credential(credential),
            timeout: options.timeout,
            download_timeout: options.download_timeout,
            tls,
        })
    }

    /// `GET /snapshots/latest`, with `If-None-Match` naming the active snapshot envelope.
    ///
    /// # Errors
    ///
    /// Transport errors, an oversized body, an unexpected status.
    pub async fn latest(&self, if_none_match: Option<&str>) -> Result<Latest, ClientError> {
        let etag = if_none_match.map(|etag| format!("\"{etag}\""));
        let max = Document::RuntimeSyncResponse.limits().max_bytes;
        let response = self
            .send(
                Method::GET,
                "/snapshots/latest",
                etag.as_deref(),
                None,
                self.timeout,
                max,
            )
            .await?;
        match response {
            (304, _) => Ok(Latest::NotModified),
            (404, _) => Ok(Latest::None),
            (200, body) => Ok(Latest::Body(body)),
            (status, _) => Err(ClientError::Status(status)),
        }
    }

    /// `GET /artifacts/{digest}`: the signed artifact envelope, `None` on 404.
    ///
    /// # Errors
    ///
    /// Transport errors, an oversized body, an unexpected status.
    pub async fn artifact(&self, digest: &str) -> Result<Option<Bytes>, ClientError> {
        let max = Document::SignedEnvelope.limits().max_bytes;
        let path = format!("/artifacts/{digest}");
        match self
            .send(Method::GET, &path, None, None, self.timeout, max)
            .await?
        {
            (200, body) => Ok(Some(body)),
            (404, _) => Ok(None),
            (status, _) => Err(ClientError::Status(status)),
        }
    }

    /// `GET /blobs/{digest}`: the bytes, at most `max_bytes`; `None` on 404. The caller checks
    /// the digest and the exact size.
    ///
    /// # Errors
    ///
    /// Transport errors (including a body cut short), a body over `max_bytes`, an unexpected
    /// status.
    pub async fn blob(&self, digest: &str, max_bytes: usize) -> Result<Option<Bytes>, ClientError> {
        let path = format!("/blobs/{digest}");
        match self
            .send(
                Method::GET,
                &path,
                None,
                None,
                self.download_timeout,
                max_bytes,
            )
            .await?
        {
            (200, body) => Ok(Some(body)),
            (404, _) => Ok(None),
            (status, _) => Err(ClientError::Status(status)),
        }
    }

    /// `POST /ack`.
    ///
    /// # Errors
    ///
    /// Transport errors or a status other than 200/204.
    pub async fn ack(&self, body: Vec<u8>) -> Result<(), ClientError> {
        match self
            .send(
                Method::POST,
                "/ack",
                None,
                Some(Bytes::from(body)),
                self.timeout,
                64 * 1024,
            )
            .await?
        {
            (200 | 204, _) => Ok(()),
            (status, _) => Err(ClientError::Status(status)),
        }
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        if_none_match: Option<&str>,
        body: Option<Bytes>,
        timeout: Duration,
        max_bytes: usize,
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
        let mut request = Request::builder()
            .method(method)
            .uri(format!("{}{API_PREFIX}{path}", endpoint.prefix))
            .header(header::HOST, host_header)
            .header(
                header::AUTHORIZATION,
                format!("Bearer {}", self.credential.0),
            )
            .header(
                header::USER_AGENT,
                concat!("eachform-runtime/", env!("CARGO_PKG_VERSION")),
            )
            .header("x-trace-id", super::random_hex(16));
        if let Some(etag) = if_none_match {
            request = request.header(header::IF_NONE_MATCH, etag);
        }
        let body = match body {
            Some(bytes) => {
                request = request.header(header::CONTENT_TYPE, "application/json");
                Full::new(bytes)
            }
            None => Full::new(Bytes::new()),
        };
        let request = request.body(body).map_err(|e| transport(&e))?;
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
                    exchange(TokioIo::new(stream), request, max_bytes).await
                }
                None => exchange(TokioIo::new(tcp), request, max_bytes).await,
            }
        };
        tokio::time::timeout(timeout, exchange)
            .await
            .map_err(|_| ClientError::Transport("timed out".into()))?
    }
}

async fn exchange<T>(
    io: T,
    request: Request<Full<Bytes>>,
    max_bytes: usize,
) -> Result<(u16, Bytes), ClientError>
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
        let response: Response<Incoming> = sender
            .send_request(request)
            .await
            .map_err(|e| transport(&e))?;
        let status = response.status().as_u16();
        let body = response.into_body();
        if body
            .size_hint()
            .exact()
            .is_some_and(|length| length > max_bytes as u64)
        {
            return Err(ClientError::TooLarge(max_bytes));
        }
        let body = Limited::new(body, max_bytes)
            .collect()
            .await
            .map_err(|e| {
                if e.downcast_ref::<http_body_util::LengthLimitError>()
                    .is_some()
                {
                    ClientError::TooLarge(max_bytes)
                } else {
                    ClientError::Transport(format!("response body: {e}"))
                }
            })?
            .to_bytes();
        Ok((status, body))
    }
    .await;
    driver.abort();
    result
}

fn read_credential(path: &Path) -> Result<String, String> {
    use std::io::Read as _;
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| {
            file.take(MAX_CREDENTIAL_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
        })
        .map_err(|e| format!("credential file: {}", e.kind()))?;
    if bytes.len() > MAX_CREDENTIAL_BYTES {
        return Err("credential file is too large".into());
    }
    let text = String::from_utf8(bytes).map_err(|_| "credential file is not UTF-8".to_owned())?;
    let credential = text.trim();
    if credential.is_empty() || !credential.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("credential file must hold one printable ASCII token".into());
    }
    Ok(credential.to_owned())
}

pub(crate) fn parse_url(url: &str) -> Result<Endpoint, String> {
    let bad = || format!("control-plane URL `{url}` must be http(s)://host[:port][/prefix]");
    let (tls, rest) = if let Some(rest) = url.strip_prefix("https://") {
        (true, rest)
    } else if let Some(rest) = url.strip_prefix("http://") {
        (false, rest)
    } else {
        return Err(bad());
    };
    if rest.contains(['?', '#', '@', ' ', '\\']) {
        return Err(bad());
    }
    let (authority, prefix) = rest.split_once('/').map_or((rest, ""), |(a, p)| (a, p));
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let (host, after) = bracketed.split_once(']').ok_or_else(bad)?;
        let port = match after.strip_prefix(':') {
            Some(port) => port.parse::<u16>().map_err(|_| bad())?,
            None if after.is_empty() => default_port(tls),
            None => return Err(bad()),
        };
        (host, port)
    } else {
        match authority.split_once(':') {
            Some((host, port)) => (host, port.parse::<u16>().map_err(|_| bad())?),
            None => (authority, default_port(tls)),
        }
    };
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-.:".contains(&b))
    {
        return Err(bad());
    }
    let prefix = prefix.trim_end_matches('/');
    if !prefix
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"-._/".contains(&b))
    {
        return Err(bad());
    }
    Ok(Endpoint {
        tls,
        host: host.to_ascii_lowercase(),
        port,
        prefix: if prefix.is_empty() {
            String::new()
        } else {
            format!("/{prefix}")
        },
    })
}

const fn default_port(tls: bool) -> u16 {
    if tls { 443 } else { 80 }
}

fn is_loopback(host: &str) -> bool {
    host == "localhost"
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// rustls with aws-lc-rs: TLS 1.3 cipher suites only, X25519MLKEM768 only (ADR-0010).
pub(crate) fn tls_connector(ca_file: Option<&Path>) -> Result<tokio_rustls::TlsConnector, String> {
    Ok(tokio_rustls::TlsConnector::from(Arc::new(tls_config(
        ca_file,
    )?)))
}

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls_parse_and_plain_http_is_loopback_only() {
        let endpoint = parse_url("https://registry.example.com/eachform/").unwrap();
        assert!(endpoint.tls);
        assert_eq!(endpoint.port, 443);
        assert_eq!(endpoint.prefix, "/eachform");
        let endpoint = parse_url("http://127.0.0.1:8521").unwrap();
        assert_eq!((endpoint.port, endpoint.prefix.as_str()), (8521, ""));
        let endpoint = parse_url("http://[::1]:9000").unwrap();
        assert_eq!((endpoint.host.as_str(), endpoint.port), ("::1", 9000));
        for bad in [
            "ftp://x",
            "http://user@host",
            "http://host?x",
            "http://host:port",
            "http://",
            "http://[::1",
        ] {
            assert!(parse_url(bad).is_err(), "{bad}");
        }
        assert!(is_loopback("localhost") && is_loopback("127.0.0.1") && is_loopback("::1"));
        assert!(!is_loopback("registry.example.com"));

        let dir = tempfile::tempdir().unwrap();
        let credential = dir.path().join("credential");
        std::fs::write(&credential, "rt_secret\n").unwrap();
        let options = |url| ClientOptions {
            url,
            credential_file: &credential,
            allow_plain_http: false,
            ca_file: None,
            timeout: Duration::from_secs(1),
            download_timeout: Duration::from_secs(1),
        };
        assert!(Client::new(&options("http://127.0.0.1:1")).is_ok());
        let error = Client::new(&options("http://registry.internal:80")).unwrap_err();
        assert!(error.contains("loopback"), "{error}");
        let mut allowed = options("http://registry.internal:80");
        allowed.allow_plain_http = true;
        assert!(Client::new(&allowed).is_ok());
        assert!(!format!("{:?}", Client::new(&allowed).unwrap()).contains("rt_secret"));
    }

    #[test]
    fn tls_is_1_3_with_ml_kem_only() {
        let config = tls_config(None).unwrap();
        let provider = config.crypto_provider();
        assert_eq!(provider.kx_groups.len(), 1);
        assert_eq!(
            provider.kx_groups[0].name(),
            rustls::NamedGroup::X25519MLKEM768
        );
        assert!(
            provider
                .cipher_suites
                .iter()
                .all(|suite| matches!(suite, rustls::SupportedCipherSuite::Tls13(_)))
        );
    }
}
