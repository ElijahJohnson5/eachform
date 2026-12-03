use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use laravel::Application;
use laravel::foundation::ApplicationBuilder;
use serde_json::{Value, json};

use crate::services::signer::{self, EnvelopeSigner, PayloadType};
use crate::support::digest;

/// Create a fresh application for tests, reading `.env.testing` or `.env` with the overrides below.
pub fn create() -> Application {
    configure().create()
}

/// The test application, signing with [`TestSigner`].
pub fn configure() -> ApplicationBuilder {
    configure_unsigned().with_services(|app| {
        app.instance_as(Arc::new(TestSigner) as Arc<dyn EnvelopeSigner>);
    })
}

/// The test application with the production signer wiring (no keys configured, so it fails closed).
pub fn configure_unsigned() -> ApplicationBuilder {
    crate::configure()
        .for_testing(env!("CARGO_MANIFEST_DIR"))
        .with_envs([
            ("APP_ENV", "testing"),
            ("APP_DEBUG", "true"),
            ("BCRYPT_ROUNDS", "4"),
            ("BROADCAST_CONNECTION", "discard"),
            ("CACHE_STORE", "memory"),
            ("FEATURE_STORE", "memory"),
            ("INERTIA_SSR", "false"),
            ("MAIL_MAILER", "log"),
            ("OTEL_SDK_DISABLED", "true"),
            ("QUEUE_CONNECTION", "sync"),
            ("SEARCH_ENGINE", "database"),
            ("SESSION_DRIVER", "memory"),
            ("SMS_SENDER", "log"),
            ("WORKFLOW_STORE", "memory"),
        ])
        .refresh_database()
}

/// A stand-in for the SLH-DSA signer in tests: the "signature" is a SHA-256 of the signing
/// input, so envelopes have the real shape and change with their payload, but prove nothing.
#[derive(Debug)]
pub struct TestSigner;

impl EnvelopeSigner for TestSigner {
    fn sign(&self, payload_type: PayloadType, payload: &Value) -> laravel::Result<Value> {
        let input = signer::signing_input(payload_type, payload)?;
        let value = URL_SAFE_NO_PAD.encode(digest::of_bytes(&input));
        let signature = json!({ "keyId": "test-online", "alg": "test-sha256", "value": value });
        let certificate = json!({
            "protocol": 1,
            "payloadType": "adaptive/key-certificate",
            "payload": {
                "protocol": 1,
                "keyId": "test-online",
                "alg": "test-sha256",
                "publicKey": "",
                "purposes": ["artifact", "snapshot", "index"],
                "notBefore": "2026-01-01T00:00:00Z",
                "notAfter": "2027-01-01T00:00:00Z",
                "issuer": "test-root",
            },
            "signature": { "keyId": "test-root", "alg": "test-sha256", "value": "" },
        });

        Ok(signer::envelope(payload_type, payload, &signature, &certificate))
    }
}
