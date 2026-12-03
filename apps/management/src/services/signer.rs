//! The signing boundary (ADR-0010, contracts §1). Approvals and snapshot publication sign
//! through [`EnvelopeSigner`]; nothing else in the app touches key material.

use std::fmt::Debug;
use std::sync::Arc;

use laravel::container::Inject;
use serde_json::{Value, json};

use crate::config::registry::Registry;
use crate::support::digest;
use crate::support::errors::RegistryError;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PayloadType {
    Artifact,
    InstallationSnapshot,
    InstallationIndex,
}

impl PayloadType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Artifact => "adaptive/artifact",
            Self::InstallationSnapshot => "adaptive/installation-snapshot",
            Self::InstallationIndex => "adaptive/installation-index",
        }
    }
}

/// Produces signed envelopes:
/// `{ protocol, payloadType, payload, signature: { keyId, alg, value }, certificate }`.
pub trait EnvelopeSigner: Send + Sync + Debug {
    fn sign(&self, payload_type: PayloadType, payload: &Value) -> laravel::Result<Value>;
}

/// The domain-separated bytes a signature covers:
/// `adaptive-signature-v1\n<payloadType>\n<canonical JSON of payload>`.
pub fn signing_input(payload_type: PayloadType, payload: &Value) -> laravel::Result<Vec<u8>> {
    let mut input = format!("adaptive-signature-v1\n{}\n", payload_type.as_str()).into_bytes();
    input.extend(digest::canonical(payload)?);
    Ok(input)
}

/// Assembles an envelope around a signature the signer produced.
pub fn envelope(payload_type: PayloadType, payload: &Value, signature: &Value, certificate: &Value) -> Value {
    json!({
        "protocol": 1,
        "payloadType": payload_type.as_str(),
        "payload": payload,
        "signature": signature,
        "certificate": certificate,
    })
}

/// Resolves the configured signer, or fails closed with 503 when no keys are configured.
pub async fn resolve() -> laravel::Result<Inject<dyn EnvelopeSigner>> {
    laravel::resolve::<dyn EnvelopeSigner>().await
}

/// Container factory: the signer is built from key files, never from request input.
pub fn from_config(registry: &Registry) -> laravel::Result<Arc<dyn EnvelopeSigner>> {
    match (&registry.signing_key_file, &registry.signing_cert_file) {
        (Some(_), Some(_)) => {
            Err(RegistryError::Unavailable("SLH-DSA signing is not available in this build yet.").into())
        }
        _ => Err(RegistryError::Unavailable(
            "Signing keys are not configured (ADAPTIVE_SIGNING_KEY_FILE, ADAPTIVE_SIGNING_CERT_FILE).",
        )
        .into()),
    }
}
