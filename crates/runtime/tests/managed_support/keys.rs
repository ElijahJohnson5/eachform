//! SLH-DSA test keys: a root, an online key certified by it, and the trust root.

use std::path::{Path, PathBuf};

use eachform_protocol::signature::{
    EnvelopeSigner, FileSigner, KeyCertificate, Purpose, SignatureAlg, Signer, SigningKeyFile,
    TrustRoot, certify,
};
use eachform_protocol::utc::{UnixSeconds, format_utc_seconds, now_unix_seconds};

/// A root key, an online key certified by it, and the trust root that trusts the root.
pub struct Keys {
    pub root: FileSigner,
    pub online: EnvelopeSigner,
    /// The online key's private key file (to certify it again).
    pub online_key: SigningKeyFile,
    pub trust: TrustRoot,
}

impl Keys {
    /// Fresh keys; the online key is certified for every purpose from an hour ago for 30 days.
    #[must_use]
    pub fn new() -> Self {
        Self::with_root("test-root")
    }

    /// As [`Self::new`], with root key id `root_id`.
    #[must_use]
    pub fn with_root(root_id: &str) -> Self {
        let now = now_unix_seconds();
        Self::with_certificate_and_root(
            root_id,
            now - 3600,
            now + 30 * 86_400,
            &[Purpose::Artifact, Purpose::Snapshot, Purpose::Index],
        )
    }

    /// Fresh keys with a certificate valid in `[not_before, not_after)` for `purposes`.
    #[must_use]
    pub fn with_certificate(
        not_before: UnixSeconds,
        not_after: UnixSeconds,
        purposes: &[Purpose],
    ) -> Self {
        Self::with_certificate_and_root("test-root", not_before, not_after, purposes)
    }

    fn with_certificate_and_root(
        root_id: &str,
        not_before: UnixSeconds,
        not_after: UnixSeconds,
        purposes: &[Purpose],
    ) -> Self {
        let root = FileSigner::generate(root_id).unwrap();
        let trust = TrustRoot {
            protocol: 1,
            roots: vec![root.root_key()],
        };
        let online = FileSigner::generate("test-online").unwrap();
        let online_key = online.key_file();
        let online = certified(&root, online, not_before, not_after, purposes);
        Self {
            root,
            online,
            online_key,
            trust,
        }
    }

    /// Writes the trust root file and returns its path.
    pub fn write_trust_root(&self, dir: &Path) -> PathBuf {
        let path = dir.join("trust-root.json");
        std::fs::write(&path, serde_json::to_vec(&self.trust).unwrap()).unwrap();
        path
    }
}

/// `online` certified by `root`.
#[must_use]
pub fn certified(
    root: &FileSigner,
    online: FileSigner,
    not_before: UnixSeconds,
    not_after: UnixSeconds,
    purposes: &[Purpose],
) -> EnvelopeSigner {
    let certificate = certify(
        &KeyCertificate {
            protocol: 1,
            key_id: online.key_id().to_owned(),
            alg: SignatureAlg::SlhDsaSha2_128s,
            public_key: eachform_protocol::encoding::base64url_encode(online.public_key()),
            purposes: purposes.to_vec(),
            not_before: format_utc_seconds(not_before).unwrap(),
            not_after: format_utc_seconds(not_after).unwrap(),
            issuer: root.key_id().to_owned(),
        },
        root,
    )
    .unwrap();
    EnvelopeSigner::new(Box::new(online), certificate).unwrap()
}
