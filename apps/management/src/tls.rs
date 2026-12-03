//! The process-wide rustls crypto provider (ADR-0010).
//!
//! Laravel installs rustls's `ring` provider as the process default unless one is already set,
//! and ring has no post-quantum key exchange. `configure` installs aws-lc-rs first, restricted
//! to TLS 1.3 cipher suites and the X25519MLKEM768 group, so every client that builds its rustls
//! config from the process default (Laravel's HTTP client, Redis) gets TLS 1.3 with hybrid
//! post-quantum key exchange or no connection at all.
//!
//! Not covered, because Laravel Rust 0.1.4 pins them to ring with no setting to change it (see
//! docs/phase1/pq-tls.md): the database pool (sqlx is built with `tls-rustls-ring`, which picks
//! ring over aws-lc-rs at compile time) and the S3, SQS and SES clients
//! (`CryptoMode::Ring`).

use rustls::SupportedCipherSuite;
use rustls::crypto::{CryptoProvider, aws_lc_rs};

/// aws-lc-rs with TLS 1.3 cipher suites only and X25519MLKEM768 as the only key exchange group.
pub fn crypto_provider() -> CryptoProvider {
    let mut provider = aws_lc_rs::default_provider();
    provider
        .cipher_suites
        .retain(|suite| matches!(suite, SupportedCipherSuite::Tls13(_)));
    provider.kx_groups = vec![aws_lc_rs::kx_group::X25519MLKEM768];
    provider
}

/// Installs [`crypto_provider`] as the process default. The first install in a process wins, so
/// this runs before Laravel builds the application and installs its own.
pub fn install_crypto_provider() {
    // Err means a provider is already installed: ours, from an earlier `configure` in this process.
    let _ = crypto_provider().install_default();
}
