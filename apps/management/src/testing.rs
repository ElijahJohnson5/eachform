#![allow(clippy::expect_used)]

use adaptive_protocol::encoding::base64url_encode;
use adaptive_protocol::signature::{
    EnvelopeSigner, FileSigner, KEY_SEED_BYTES, KeyCertificate, Purpose, SignatureAlg, Signer as _, TrustRoot, certify,
};
use adaptive_protocol::utc::{UnixSeconds, format_utc_seconds, now_unix_seconds};
use laravel::Application;
use laravel::foundation::ApplicationBuilder;

use crate::services::signer::OnlineSigner;

/// Create a fresh application for tests, reading `.env.testing` or `.env` with the overrides below.
pub fn create() -> Application {
    configure().create()
}

/// The test application, signing with real SLH-DSA test keys ([`default_signer`]).
pub fn configure() -> ApplicationBuilder {
    configure_unsigned().with_services(|app| {
        app.instance(default_signer());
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

/// Fixed seeds of the test keys. They are public: never trust these keys outside tests.
const TEST_ROOT_SEED: [u8; KEY_SEED_BYTES] = [0x52; KEY_SEED_BYTES];
const TEST_ONLINE_SEED: [u8; KEY_SEED_BYTES] = [0x4f; KEY_SEED_BYTES];
pub const TEST_ROOT_KEY_ID: &str = "test-root";
pub const TEST_ONLINE_KEY_ID: &str = "test-online";

fn root() -> FileSigner {
    FileSigner::from_seed(TEST_ROOT_KEY_ID, &TEST_ROOT_SEED).expect("the test root seed is valid")
}

/// The trust root of the test keys: what tests verify every envelope the app signs against.
pub fn trust_root() -> TrustRoot {
    TrustRoot {
        protocol: 1,
        roots: vec![root().root_key()],
    }
}

/// A real SLH-DSA online signer whose certificate (all three purposes) is valid from
/// `not_before` to `not_after` (Unix seconds), certified by the test root.
pub fn signer(not_before: UnixSeconds, not_after: UnixSeconds) -> OnlineSigner {
    let online = FileSigner::from_seed(TEST_ONLINE_KEY_ID, &TEST_ONLINE_SEED).expect("the test online seed is valid");
    let certificate = KeyCertificate {
        protocol: 1,
        key_id: TEST_ONLINE_KEY_ID.to_owned(),
        alg: SignatureAlg::SlhDsaSha2_128s,
        public_key: base64url_encode(online.public_key()),
        purposes: vec![Purpose::Artifact, Purpose::Snapshot, Purpose::Index],
        not_before: format_utc_seconds(not_before).expect("a representable time"),
        not_after: format_utc_seconds(not_after).expect("a representable time"),
        issuer: TEST_ROOT_KEY_ID.to_owned(),
    };
    let envelope = certify(&certificate, &root()).expect("the test root certifies");
    let signer = EnvelopeSigner::new(Box::new(online), envelope).expect("the certificate matches the key");
    OnlineSigner::new(signer, trust_root(), not_before).expect("the test certificate verifies")
}

/// The default test signer: certified from a day ago for 90 days.
pub fn default_signer() -> OnlineSigner {
    let now = now_unix_seconds();
    signer(now - 86_400, now + 90 * 86_400)
}
