//! The signing boundary (ADR-0010; `protocol/README.md`, Signatures). Approvals and snapshot
//! publication sign through [`OnlineSigner`]: an SLH-DSA online key with its root-signed
//! certificate, checked against the trust root runtimes use. Nothing else in the app touches key
//! material, and nothing here logs it.

use std::path::Path;

use eachform_protocol::signature::{
    EnvelopeSigner, KeyFileError, SignatureError, SignedEnvelope, SignedPayload, TrustRoot,
};
use eachform_protocol::utc::{UnixSeconds, format_utc_seconds, parse_utc_seconds};
use laravel::container::Inject;

use crate::config::registry::Registry;
use crate::support::errors::RegistryError;

pub use eachform_protocol::signature::PayloadType;

/// A certificate this close to its `notAfter` is logged as a warning at startup and on every
/// signature.
pub const EXPIRY_WARNING_SECONDS: i64 = 14 * 86_400;

const NOT_CONFIGURED: &str = "Signing keys are not configured (EACHFORM_SIGNING_KEY_FILE, EACHFORM_SIGNING_CERT_FILE, EACHFORM_TRUST_ROOT_FILE).";
const CERTIFICATE_NOT_VALID: &str = "The signing certificate is not valid now; renew it.";

/// The control plane's online key, its certificate and the trust root the certificate must
/// verify under. Built once from key files, never from request input.
#[derive(Debug)]
pub struct OnlineSigner {
    signer: EnvelopeSigner,
    trust: TrustRoot,
    not_before: UnixSeconds,
    not_after: UnixSeconds,
}

impl OnlineSigner {
    /// Pairs a signer with the trust root and checks the certificate chain at `now`. A
    /// certificate that is merely outside its validity window is accepted here (signing then
    /// fails with 503 until it is renewed), so an expiring key never takes the whole control
    /// plane down; any other chain error (wrong root, bad signature) is a configuration error.
    pub fn new(signer: EnvelopeSigner, trust: TrustRoot, now: UnixSeconds) -> Result<Self, String> {
        let certificate = signer.key_certificate().clone();
        let (Some(not_before), Some(not_after)) = (
            parse_utc_seconds(&certificate.not_before),
            parse_utc_seconds(&certificate.not_after),
        ) else {
            return Err("the signing certificate has invalid validity times".to_owned());
        };
        let online = Self {
            signer,
            trust,
            not_before,
            not_after,
        };
        match online.signer.check(&online.trust, now) {
            Ok(()) => {}
            Err(SignatureError::CertificateExpired | SignatureError::CertificateNotYetValid) => {
                tracing::error!(
                    key_id = online.key_id(),
                    not_before = %certificate.not_before,
                    not_after = %certificate.not_after,
                    "the signing certificate is not valid now; approvals and snapshots fail closed until it is renewed"
                );
            }
            Err(error) => {
                return Err(format!(
                    "the signing certificate does not verify under the trust root: {}",
                    error.code()
                ));
            }
        }
        Ok(online)
    }

    /// Loads the online key, its certificate and the trust root from files.
    pub fn from_files(key: &Path, certificate: &Path, trust_root: &Path, now: UnixSeconds) -> Result<Self, String> {
        let signer = EnvelopeSigner::from_files(key, certificate)
            .map_err(|error| format!("signing key or certificate: {}", describe(&error)))?;
        let trust = TrustRoot::read(trust_root).map_err(|error| format!("trust root: {}", describe(&error)))?;
        Self::new(signer, trust, now)
    }

    pub fn key_id(&self) -> &str {
        self.signer.key_id()
    }

    pub const fn trust_root(&self) -> &TrustRoot {
        &self.trust
    }

    /// Start of the certificate's validity (inclusive).
    pub const fn not_before(&self) -> UnixSeconds {
        self.not_before
    }

    /// End of the certificate's validity (exclusive): nothing it signs verifies from then on, so
    /// no snapshot may claim a lease beyond it.
    pub const fn not_after(&self) -> UnixSeconds {
        self.not_after
    }

    /// Whether the certificate ends within [`EXPIRY_WARNING_SECONDS`] of `now`.
    pub const fn expires_soon(&self, now: UnixSeconds) -> bool {
        self.not_after - now <= EXPIRY_WARNING_SECONDS
    }

    /// Signs a typed payload. Refuses (503) while the certificate is outside its validity at
    /// the app's current time; warns when it is about to expire.
    pub fn sign<T: SignedPayload>(&self, payload: &T) -> laravel::Result<SignedEnvelope> {
        let now = laravel::now().timestamp().as_second();
        if let Err(error) = self.signer.check(&self.trust, now) {
            tracing::error!(key_id = self.key_id(), code = error.code(), "refusing to sign");
            return Err(RegistryError::Unavailable(CERTIFICATE_NOT_VALID).into());
        }
        self.warn_if_expiring(now);
        self.signer.sign(payload).map_err(|error| {
            tracing::error!(key_id = self.key_id(), %error, "signing failed");
            RegistryError::invalid(format!("Signing failed: {error}"))
        })
    }

    /// Logs the certificate's expiry: a warning within [`EXPIRY_WARNING_SECONDS`].
    pub fn warn_if_expiring(&self, now: UnixSeconds) {
        let not_after = format_utc_seconds(self.not_after).unwrap_or_default();
        if self.expires_soon(now) {
            tracing::warn!(
                key_id = self.key_id(),
                %not_after,
                days_left = (self.not_after - now) / 86_400,
                "the signing certificate expires soon; certify a new online key"
            );
        }
    }
}

/// Resolves the configured signer, or fails closed with 503 when no keys are configured.
pub async fn resolve() -> laravel::Result<Inject<OnlineSigner>> {
    laravel::resolve::<OnlineSigner>().await
}

/// Whether any of the signing settings is present (then all of them must be valid).
pub const fn is_configured(registry: &Registry) -> bool {
    registry.signing_key_file.is_some() || registry.signing_cert_file.is_some() || registry.trust_root_file.is_some()
}

/// Container factory: the signer from the configured files, checked against the trust root.
pub fn from_config(registry: &Registry) -> laravel::Result<OnlineSigner> {
    let (Some(key), Some(certificate), Some(trust_root)) = (
        &registry.signing_key_file,
        &registry.signing_cert_file,
        &registry.trust_root_file,
    ) else {
        return Err(RegistryError::Unavailable(NOT_CONFIGURED).into());
    };
    let now = laravel::now().timestamp().as_second();
    let signer = OnlineSigner::from_files(Path::new(key), Path::new(certificate), Path::new(trust_root), now).map_err(
        |message| {
            tracing::error!(%message, "the signing configuration is invalid");
            laravel::Error::from(RegistryError::Unavailable("The signing configuration is invalid."))
        },
    )?;
    tracing::info!(
        key_id = signer.key_id(),
        not_after = %format_utc_seconds(signer.not_after()).unwrap_or_default(),
        roots = signer.trust_root().roots.len(),
        "signing with the online key"
    );
    signer.warn_if_expiring(now);
    Ok(signer)
}

/// A key file error without its content: a malformed private key file's validation message
/// could quote the key.
fn describe(error: &KeyFileError) -> String {
    match error {
        KeyFileError::Invalid(error) => format!("not a valid key document (stage {:?})", error.stage()),
        other => other.to_string(),
    }
}
