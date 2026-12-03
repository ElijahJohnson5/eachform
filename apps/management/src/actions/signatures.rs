//! What the UI shows of a signed envelope: digests and key ids, never the signature bytes (an
//! SLH-DSA-SHA2-128s signature is 7,856 bytes and means nothing to a reader).

use serde::Serialize;
use serde_json::Value;

use crate::support::blobs;

/// The signer of an envelope and the certificate that vouches for its key.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureSummary {
    pub envelope_digest: String,
    pub key_id: Option<String>,
    pub alg: Option<String>,
    /// The root key that certified the signing key.
    pub issuer: Option<String>,
    pub certificate_not_after: Option<String>,
}

/// Summarizes the envelope stored under `envelope_digest` (an approval's).
pub async fn summary(envelope_digest: &str) -> laravel::Result<SignatureSummary> {
    let envelope = blobs::get_json(envelope_digest).await?;
    let text = |value: &Value| value.as_str().map(str::to_owned);
    let certificate = &envelope["certificate"]["payload"];
    Ok(SignatureSummary {
        envelope_digest: envelope_digest.to_owned(),
        key_id: text(&envelope["signature"]["keyId"]),
        alg: text(&envelope["signature"]["alg"]),
        issuer: text(&certificate["issuer"]),
        certificate_not_after: text(&certificate["notAfter"]),
    })
}
