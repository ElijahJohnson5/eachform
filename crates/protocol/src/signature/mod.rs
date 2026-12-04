//! Signed envelopes, key certificates and trust roots: SLH-DSA-SHA2-128s (FIPS 205), per
//! ADR-0010. Specified in `protocol/README.md` ("Signatures") and mirrored in
//! `@eachform/protocol/signature`; both assert `protocol/fixtures/signatures/`.
//!
//! An offline **root** key signs short-lived **key certificates** for online keys; an online key
//! signs artifacts, installation snapshots and installation indexes. Verifiers trust only root
//! public keys (a [`TrustRoot`]), and every non-certificate envelope carries its one certificate.
//!
//! The signed message is `eachform-signature-v1\n<payloadType>\n<RFC 8785 payload>`, signed with
//! the payload type as the FIPS 205 context string. The object digest of an envelope is the
//! digest of its payload, so re-signing never changes an artifact's identity.
//!
//! This module is the only place that names the `slh-dsa` crate.

mod envelope;
mod error;
mod keys;
mod sign;
mod verify;

pub use envelope::*;
pub use error::*;
pub use keys::*;
pub use sign::*;
pub use verify::*;

/// First line of every signed message (scheme version 1).
pub const SIGNING_PREFIX: &str = "eachform-signature-v1";
/// SLH-DSA-SHA2-128s public key size.
pub const PUBLIC_KEY_BYTES: usize = 32;
/// SLH-DSA-SHA2-128s private key size (`SK.seed || SK.prf || PK.seed || PK.root`).
pub const PRIVATE_KEY_BYTES: usize = 64;
/// SLH-DSA-SHA2-128s signature size.
pub const SIGNATURE_BYTES: usize = 7856;
/// Bytes drawn from the OS RNG to generate a key (`SK.seed || SK.prf || PK.seed`).
pub const KEY_SEED_BYTES: usize = 48;
/// Longest validity window of a key certificate, in days (ADR-0010). There is no revocation
/// list, so a leaked online key stays usable until its certificate expires; verifiers refuse a
/// longer window (`invalid_certificate`, semantic stage) even when the root signed it.
pub const MAX_CERTIFICATE_LIFETIME_DAYS: i64 = 400;
/// [`MAX_CERTIFICATE_LIFETIME_DAYS`] in seconds: `notAfter - notBefore` may not exceed it.
pub const MAX_CERTIFICATE_LIFETIME_SECONDS: i64 = MAX_CERTIFICATE_LIFETIME_DAYS * 86_400;
