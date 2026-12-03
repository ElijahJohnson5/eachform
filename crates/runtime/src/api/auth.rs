//! The runtime's signing keys.
//!
//! The scheme itself (headers, string to sign, HMAC, timestamp and key-list rules) is
//! [`adaptive_protocol::signing`], specified in `protocol/README.md` ("Runtime private API") and
//! asserted against `protocol/fixtures/signing/vectors.json` by the protocol crate. This module
//! only holds the configured keys; the HTTP mapping is in `handlers` and the nonce cache in
//! [`replay`](super::replay).
//!
//! Secrets come from `ADAPTIVE_RUNTIME_KEYS` (`id:hexsecret[,id:hexsecret]`, lowercase hex, at
//! least 32 bytes) and are never logged or displayed.

use std::collections::BTreeMap;
use std::fmt;

use adaptive_protocol::signing::{self, MIN_SECRET_BYTES, RUNTIME_KEYS_ENV, ResponseKey};

/// The configured signing keys by key id. `Debug` lists the ids only.
#[derive(Clone, Default)]
pub struct Keys(BTreeMap<String, Key>);

/// One key: the secret that verifies requests and the response key derived from it once.
#[derive(Clone)]
struct Key {
    secret: Vec<u8>,
    response: ResponseKey,
}

impl fmt::Debug for Keys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("Keys")
            .field(&self.0.keys().collect::<Vec<_>>())
            .finish()
    }
}

/// Why `ADAPTIVE_RUNTIME_KEYS` was refused. Never contains secret material.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum KeysError {
    /// Not set or empty.
    #[error("no signing keys configured (set {RUNTIME_KEYS_ENV}=id:hexsecret[,id:hexsecret])")]
    Empty,
    /// Malformed (see [`signing::parse_runtime_keys`]).
    #[error(
        "{RUNTIME_KEYS_ENV} must be id:hexsecret[,id:hexsecret] with ids ^[a-z0-9-]{{1,32}}$ listed once and lowercase hex secrets of at least {MIN_SECRET_BYTES} bytes"
    )]
    Malformed,
}

impl Keys {
    /// Parses `ADAPTIVE_RUNTIME_KEYS` with [`signing::parse_runtime_keys`].
    ///
    /// # Errors
    ///
    /// See [`KeysError`].
    pub fn parse(spec: &str) -> Result<Self, KeysError> {
        if spec.is_empty() {
            return Err(KeysError::Empty);
        }
        let secrets = signing::parse_runtime_keys(spec).map_err(|_| KeysError::Malformed)?;
        secrets
            .into_iter()
            .map(|(id, secret)| {
                let response = ResponseKey::derive(&secret).map_err(|_| KeysError::Malformed)?;
                Ok((id, Key { secret, response }))
            })
            .collect::<Result<_, _>>()
            .map(Self)
    }

    /// Whether `id` is configured.
    #[must_use]
    pub fn contains(&self, id: &str) -> bool {
        self.0.contains_key(id)
    }

    /// Checks `signature` (the header value) for key `id` over `signing_string` with
    /// [`signing::verify`] (constant time). `false` for an unknown key.
    #[must_use]
    pub fn verify(&self, id: &str, signing_string: &str, signature: &str) -> bool {
        self.0
            .get(id)
            .is_some_and(|key| signing::verify(&key.secret, signing_string, signature))
    }

    /// The `x-adaptive-response-signature` value for a response string to sign, under the
    /// response key of `id` ([`signing::sign_response`]). `None` for an unknown key.
    #[must_use]
    pub fn sign_response(&self, id: &str, signing_string: &str) -> Option<String> {
        self.0
            .get(id)
            .map(|key| signing::sign_response(&key.response, signing_string))
    }
}

#[cfg(test)]
mod tests {
    use adaptive_protocol::signing::{body_sha256_hex, sign, signing_string};

    use super::*;

    const K1: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

    #[test]
    fn verifies_with_the_configured_key_only() {
        let keys = Keys::parse(&format!("k1:{K1}")).unwrap();
        let input = signing_string(
            "POST",
            "/v1/x",
            "1",
            &"a".repeat(32),
            &body_sha256_hex(b"{}"),
        )
        .unwrap();
        let secret: Vec<u8> = (0..32).collect();
        let signature = sign(&secret, &input).unwrap();
        assert!(keys.verify("k1", &input, &signature));
        assert!(!keys.verify("k2", &input, &signature));
        assert!(!keys.verify("k1", &input, &signature.to_uppercase()));
        assert!(!keys.verify("k1", &input, &signature.replace("v1=", "v2=")));
        assert!(!keys.verify("k1", &input, "v1="));
    }

    #[test]
    fn signs_responses_with_the_derived_key_of_the_named_key() {
        let keys = Keys::parse(&format!("k1:{K1},k2:{}", "ab".repeat(32))).unwrap();
        let input = "adaptive-response-v1\nk1\n200\n";
        let signature = keys.sign_response("k1", input).unwrap();
        let secret: Vec<u8> = (0..32).collect();
        let derived = ResponseKey::derive(&secret).unwrap();
        assert!(signing::verify_response(&derived, input, Some(&signature)));
        assert_ne!(keys.sign_response("k2", input), Some(signature.clone()));
        assert!(!keys.verify("k1", input, &signature));
        assert_eq!(keys.sign_response("k3", input), None);
    }

    #[test]
    fn parses_keys_without_echoing_secrets() {
        assert!(Keys::parse(&format!("a:{K1},b-2:{}", "ab".repeat(100))).is_ok());
        assert_eq!(Keys::parse("").unwrap_err(), KeysError::Empty);
        for bad in [
            "a".to_owned(),
            format!("A:{K1}"),
            format!("a:{}", K1.to_uppercase()),
            format!("a:{K1}, b:{K1}"),
            format!("a:{K1},a:{K1}"),
            format!("a:{}", "ab".repeat(31)),
        ] {
            let error = Keys::parse(&bad).unwrap_err();
            assert_eq!(error, KeysError::Malformed, "{bad}");
            assert!(!error.to_string().contains("0001"));
        }
        let keys = Keys::parse(&format!("a:{K1}")).unwrap();
        assert!(!format!("{keys:?}").contains("0001"));
    }
}
