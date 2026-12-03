//! TLS policy (ADR-0010) for the management app against the compose Postgres, which serves only
//! TLS 1.3 (`mise run management:test` points DATABASE_URL at it with `sslmode=verify-full`).

use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::Arc;
use std::time::Duration;

use laravel::db;
use laravel::testing::prelude::*;
use rustls::crypto::CryptoProvider;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{ClientConfig, ClientConnection, NamedGroup, ProtocolVersion, RootCertStore};

#[laravel::test]
async fn the_process_crypto_provider_is_tls13_with_x25519mlkem768_only(_app: Application) {
    let provider = CryptoProvider::get_default().expect("a process-wide provider is installed");

    let groups: Vec<NamedGroup> = provider.kx_groups.iter().map(|group| group.name()).collect();
    assert_eq!(groups, [NamedGroup::X25519MLKEM768]);
    assert!(!provider.cipher_suites.is_empty());
    for suite in &provider.cipher_suites {
        assert_eq!(suite.version().version, ProtocolVersion::TLSv1_3, "{suite:?}");
    }
}

#[laravel::test]
async fn the_database_pool_connects_over_tls_1_3(_app: Application) -> laravel::Result<()> {
    let session = db::query!("SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()")
        .select_one()
        .await?
        .ok_or_else(|| laravel::Error::msg("no pg_stat_ssl row for this backend"))?;

    let ssl: bool = session.try_get("ssl")?;
    let version: Option<String> = session.try_get("version")?;
    assert!(ssl, "the pool's connection is not encrypted");
    assert_eq!(version.as_deref(), Some("TLSv1.3"));

    Ok(())
}

#[laravel::test]
async fn the_process_crypto_provider_negotiates_x25519mlkem768_with_postgres(_app: Application) -> laravel::Result<()> {
    let provider =
        CryptoProvider::get_default().ok_or_else(|| laravel::Error::msg("no process-wide crypto provider"))?;

    let (version, group) = handshake_with_postgres(Arc::clone(provider))?;

    assert_eq!(version, ProtocolVersion::TLSv1_3);
    assert_eq!(group, NamedGroup::X25519MLKEM768);

    Ok(())
}

/// The gap Laravel Rust leaves (docs/phase1/pq-tls.md): its sqlx is built with ring, which has no
/// ML-KEM, so the pool's connections fall back to X25519. When this fails, upstream has changed
/// and the server's `/X25519` fallback can go.
#[test]
fn the_ring_provider_used_by_sqlx_can_only_negotiate_x25519() -> laravel::Result<()> {
    let ring = Arc::new(rustls::crypto::ring::default_provider());

    let (version, group) = handshake_with_postgres(ring)?;

    assert_eq!(version, ProtocolVersion::TLSv1_3);
    assert_eq!(group, NamedGroup::X25519);

    Ok(())
}

/// Opens a TCP connection to the DATABASE_URL server, asks for TLS (Postgres `SSLRequest`) and
/// completes a TLS 1.3 handshake that verifies the server against the URL's `sslrootcert`.
fn handshake_with_postgres(provider: Arc<CryptoProvider>) -> laravel::Result<(ProtocolVersion, NamedGroup)> {
    let target = DatabaseTarget::from_env()?;

    let mut roots = RootCertStore::empty();
    for certificate in CertificateDer::pem_file_iter(&target.root_cert).map_err(failed)? {
        roots.add(certificate.map_err(failed)?).map_err(failed)?;
    }
    let config = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(failed)?
        .with_root_certificates(roots)
        .with_no_client_auth();

    let mut socket = TcpStream::connect((target.host.as_str(), target.port)).map_err(failed)?;
    socket.set_read_timeout(Some(Duration::from_secs(10))).map_err(failed)?;
    socket
        .write_all(&[0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f])
        .map_err(failed)?;
    let mut answer = [0_u8; 1];
    socket.read_exact(&mut answer).map_err(failed)?;
    if answer[0] != b'S' {
        return Err(laravel::Error::msg("the server declined TLS"));
    }

    let server_name = ServerName::try_from(target.host).map_err(failed)?;
    let mut connection = ClientConnection::new(Arc::new(config), server_name).map_err(failed)?;
    while connection.is_handshaking() {
        connection.complete_io(&mut socket).map_err(failed)?;
    }

    let version = connection
        .protocol_version()
        .ok_or_else(|| laravel::Error::msg("no negotiated protocol version"))?;
    let group = connection
        .negotiated_key_exchange_group()
        .ok_or_else(|| laravel::Error::msg("no negotiated key exchange group"))?;
    Ok((version, group.name()))
}

fn failed(error: impl std::fmt::Display) -> laravel::Error {
    laravel::Error::msg(error.to_string())
}

struct DatabaseTarget {
    host: String,
    port: u16,
    root_cert: String,
}

impl DatabaseTarget {
    /// `postgres://user:password@host:port/database?sslmode=verify-full&sslrootcert=/path`
    fn from_env() -> laravel::Result<Self> {
        let url = std::env::var("DATABASE_URL").map_err(failed)?;
        let malformed = || laravel::Error::msg("DATABASE_URL needs host:port and sslrootcert");
        let (_, rest) = url.split_once('@').ok_or_else(malformed)?;
        let (authority, rest) = rest.split_once('/').ok_or_else(malformed)?;
        let (host, port) = authority.rsplit_once(':').ok_or_else(malformed)?;
        let (_, query) = rest.split_once('?').ok_or_else(malformed)?;
        let root_cert = query
            .split('&')
            .find_map(|pair| pair.strip_prefix("sslrootcert="))
            .ok_or_else(malformed)?;

        Ok(Self {
            host: host.to_owned(),
            port: port.parse().map_err(failed)?,
            root_cert: root_cert.to_owned(),
        })
    }
}
