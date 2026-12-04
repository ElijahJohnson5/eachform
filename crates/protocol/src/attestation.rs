//! Runtime attestations (ADR-0021): small JSON statements a runtime instance makes about itself
//! that a host can store and verify later, inside its own transaction.
//!
//! Two kinds, both sealed the same way:
//!
//! - **readiness** (`POST /v1/guard-readiness`): which generation the instance serves, its lease,
//!   and the guard set it enforces for one tenant and hook, bound to a host challenge;
//! - **evaluation** (header [`ATTESTATION_HEADER`] on a `POST /v1/evaluate-guard` answer): that
//!   this instance evaluated exactly this request (its body digest) with this guard set at this
//!   generation, and the outcome.
//!
//! A token is `v1.<base64url(canonical JSON)>.<hex HMAC-SHA256>`, the MAC computed under an
//! attestation key derived from the runtime key's secret with HKDF-SHA256 (salt `eachform/v1`,
//! info `eachform/v1/attestation`) over `eachform-attestation-v1\n` followed by the canonical
//! JSON bytes. Symmetric only (ADR-0010): whoever holds the runtime key can verify, and only
//! the runtime and the host hold it. The key differs from the request secret and the response
//! key, so a token can never be confused with a request signature or a response MAC.
//!
//! Shared vectors: `protocol/fixtures/attestation/vectors.json` (asserted here and by the
//! server SDK).

use std::fmt;

use hmac::{Hmac, KeyInit, Mac};
use serde::Serialize;
use serde_json::Value;
use sha2::Sha256;

use crate::canonical::{CanonicalizeError, canonical_json, digest_json};
use crate::encoding::{base64url_decode, base64url_encode};
use crate::signing::{
    MIN_SECRET_BYTES, RESPONSE_KEY_SALT, SigningError, from_hex, hkdf_sha256_32, is_lower_hex,
    to_hex,
};

/// Response header carrying an evaluation attestation.
pub const ATTESTATION_HEADER: &str = "x-eachform-guard-attestation";
/// HKDF-SHA256 info of the attestation key (ASCII); the salt is the response key's.
pub const ATTESTATION_KEY_INFO: &[u8] = b"eachform/v1/attestation";
/// First line of the MAC input.
pub const ATTESTATION_MAC_PREFIX: &str = "eachform-attestation-v1";
/// Token version prefix.
pub const TOKEN_VERSION: &str = "v1";
/// Largest token accepted, in bytes.
pub const MAX_TOKEN_BYTES: usize = 4096;

/// The key that seals attestations of one runtime key. `Debug` does not show it.
#[derive(Clone)]
pub struct AttestationKey {
    bytes: [u8; 32],
    mac: Hmac<Sha256>,
}

impl fmt::Debug for AttestationKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("AttestationKey(..)")
    }
}

impl AttestationKey {
    /// Derives the attestation key of `secret`.
    ///
    /// # Errors
    ///
    /// [`SigningError::Secret`] if the secret is shorter than [`MIN_SECRET_BYTES`].
    pub fn derive(secret: &[u8]) -> Result<Self, SigningError> {
        if secret.len() < MIN_SECRET_BYTES {
            return Err(SigningError::Secret);
        }
        let bytes = hkdf_sha256_32(RESPONSE_KEY_SALT, secret, ATTESTATION_KEY_INFO)
            .ok_or(SigningError::Secret)?;
        let mac = Hmac::<Sha256>::new_from_slice(&bytes).map_err(|_| SigningError::Secret)?;
        Ok(Self { bytes, mac })
    }

    /// The key bytes. Secret: for test vectors only, never log them.
    #[must_use]
    pub const fn as_bytes(&self) -> &[u8; 32] {
        &self.bytes
    }

    fn tag(&self, canonical: &[u8]) -> Hmac<Sha256> {
        let mut mac = self.mac.clone();
        mac.update(ATTESTATION_MAC_PREFIX.as_bytes());
        mac.update(b"\n");
        mac.update(canonical);
        mac
    }
}

/// Seals `value` (a JSON object) into a token.
///
/// # Errors
///
/// The value cannot be canonicalized (e.g. a non-finite number).
pub fn seal(key: &AttestationKey, value: &Value) -> Result<String, CanonicalizeError> {
    let canonical = canonical_json(value)?;
    let tag = key.tag(&canonical).finalize().into_bytes();
    Ok(format!(
        "{TOKEN_VERSION}.{}.{}",
        base64url_encode(&canonical),
        to_hex(&tag)
    ))
}

/// Verifies `token` under `key` and returns its JSON object, or `None` if the token is
/// malformed, too large, not canonical JSON or its MAC does not verify (constant time).
#[must_use]
pub fn open(key: &AttestationKey, token: &str) -> Option<Value> {
    if token.len() > MAX_TOKEN_BYTES {
        return None;
    }
    let mut parts = token.split('.');
    let (Some(version), Some(body), Some(mac), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return None;
    };
    if version != TOKEN_VERSION || !is_lower_hex(mac, 64) {
        return None;
    }
    let canonical = base64url_decode(body)?;
    let tag = from_hex(mac)?;
    key.tag(&canonical).verify_slice(&tag).ok()?;
    let value: Value = serde_json::from_slice(&canonical).ok()?;
    // Only canonical bytes are ever sealed; anything else did not come from `seal`.
    (value.is_object() && canonical_json(&value).ok()? == canonical).then_some(value)
}

/// One guard of a guard set: a feature and the exact artifact (managed mode: the artifact
/// descriptor digest; local mode: the manifest digest) whose guard runs.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct GuardSetMember {
    /// Feature id.
    pub feature: String,
    /// `sha256:<hex>` of the artifact.
    pub artifact: String,
}

/// The identity of a guard set: `sha256:` over the canonical JSON array of its members sorted by
/// feature and artifact (`[]` for no guards).
///
/// # Errors
///
/// Never in practice (strings only); kept for the canonicalizer's signature.
pub fn guard_set_digest(members: &[GuardSetMember]) -> Result<String, CanonicalizeError> {
    let mut sorted = members.to_vec();
    sorted.sort();
    sorted.dedup();
    Ok(digest_json(&sorted)?.as_str().to_owned())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use serde_json::json;

    use super::*;

    fn vectors() -> Value {
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../protocol/fixtures/attestation/vectors.json");
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
    }

    #[test]
    fn matches_the_shared_vectors() {
        let vectors = vectors();
        let secret = from_hex(vectors["secret"].as_str().unwrap()).unwrap();
        let key = AttestationKey::derive(&secret).unwrap();
        assert_eq!(to_hex(key.as_bytes()), vectors["key"].as_str().unwrap());
        for case in vectors["tokens"].as_array().unwrap() {
            let token = seal(&key, &case["value"]).unwrap();
            assert_eq!(token, case["token"].as_str().unwrap());
            assert_eq!(open(&key, &token).unwrap(), case["value"]);
        }
        for case in vectors["guardSets"].as_array().unwrap() {
            let members: Vec<GuardSetMember> = case["members"]
                .as_array()
                .unwrap()
                .iter()
                .map(|m| GuardSetMember {
                    feature: m["feature"].as_str().unwrap().to_owned(),
                    artifact: m["artifact"].as_str().unwrap().to_owned(),
                })
                .collect();
            assert_eq!(
                guard_set_digest(&members).unwrap(),
                case["digest"].as_str().unwrap()
            );
        }
    }

    #[test]
    fn refuses_tampered_foreign_and_malformed_tokens() {
        let key = AttestationKey::derive(&[7_u8; 32]).unwrap();
        let other = AttestationKey::derive(&[8_u8; 32]).unwrap();
        let token = seal(&key, &json!({ "kind": "evaluation", "generation": 3 })).unwrap();
        assert!(open(&key, &token).is_some());
        assert!(open(&other, &token).is_none());
        let forged = seal(&key, &json!({ "kind": "evaluation", "generation": 4 })).unwrap();
        let (_, body_and_mac) = forged.split_once('.').unwrap();
        let (forged_body, _) = body_and_mac.split_once('.').unwrap();
        let (_, mac) = token.rsplit_once('.').unwrap();
        assert!(open(&key, &format!("v1.{forged_body}.{mac}")).is_none());
        for bad in [
            "",
            "v1",
            "v2.e30.00",
            "v1.e30",
            &format!("{token}.x"),
            &"v".repeat(5000),
        ] {
            assert!(open(&key, bad).is_none(), "{bad}");
        }
        assert!(AttestationKey::derive(&[1_u8; 31]).is_err());
    }

    #[test]
    fn guard_set_digest_ignores_order() {
        let a = GuardSetMember {
            feature: "a".into(),
            artifact: "sha256:1".into(),
        };
        let b = GuardSetMember {
            feature: "b".into(),
            artifact: "sha256:2".into(),
        };
        assert_eq!(
            guard_set_digest(&[a.clone(), b.clone()]).unwrap(),
            guard_set_digest(&[b, a]).unwrap()
        );
        assert_ne!(
            guard_set_digest(&[]).unwrap(),
            guard_set_digest(&[GuardSetMember {
                feature: "a".into(),
                artifact: "sha256:1".into()
            }])
            .unwrap()
        );
    }
}
