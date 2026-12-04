//! Artifacts made from the fixture bundle and signed snapshots of them.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use eachform_protocol::signature::SignedEnvelope;
use eachform_protocol::utc::{UnixSeconds, format_utc_seconds};
use eachform_protocol::{
    ArtifactDescriptor, BlobRef, BuildProvenance, DigestRef, EnvironmentRef, FeatureManifest,
    InstallationSnapshot, ManifestRef, SnapshotInstallation, canonical_json, decode, digest_bytes,
    digest_json, installation_index_for,
};
use serde_json::{Value, json};

use super::keys::Keys;
use super::{APP, ENV_ID, ENV_NAME, FEATURE, LEASE};
use crate::support;
use crate::support::Fixture;

/// A built artifact: its files (path → bytes), descriptor and manifest.
#[derive(Clone)]
pub struct Artifact {
    pub files: BTreeMap<String, Vec<u8>>,
    pub descriptor: ArtifactDescriptor,
    pub manifest: FeatureManifest,
}

impl Artifact {
    /// The artifact digest.
    #[must_use]
    pub fn digest(&self) -> String {
        digest_json(&self.descriptor).unwrap().as_str().to_owned()
    }

    /// Every file blob: digest → bytes.
    #[must_use]
    pub fn blobs(&self) -> Vec<(String, Vec<u8>)> {
        self.files
            .values()
            .map(|bytes| (digest_bytes(bytes).as_str().to_owned(), bytes.clone()))
            .collect()
    }

    /// The digest of the file at `path`.
    #[must_use]
    pub fn blob_digest(&self, path: &str) -> String {
        digest_bytes(&self.files[path]).as_str().to_owned()
    }
}

/// The fixture contract as the control plane stores it (canonical bytes), for app [`APP`].
#[must_use]
pub fn contract_bytes(fixture: &Fixture) -> Vec<u8> {
    let mut contract = fixture.json("contract.json");
    contract["appId"] = json!(APP);
    contract["environment"] = json!(ENV_NAME);
    canonical_json(&contract).unwrap()
}

/// The fixture bundle with the reference guard (denies [`support::denied_input`]) and the
/// `inspection-panel` panel, version 1.0.0.
#[must_use]
pub fn guarded_artifact(fixture: &Fixture) -> Artifact {
    artifact_from(fixture, "1.0.0")
}

/// The same feature without a guard, with its panel renamed `inspection-panel-v2`, version
/// 1.0.1: every guard evaluation is allowed and the slot's panel id tells the generations apart.
#[must_use]
pub fn unguarded_artifact() -> Artifact {
    let fixture = Fixture::new();
    let bundle = support::BUNDLE;
    let panel =
        std::fs::read(fixture.root().join(bundle).join("ui/inspection-panel.json")).unwrap();
    // Other bytes than the first panel (a blob of its own): compact JSON.
    let panel: Value = serde_json::from_slice(&panel).unwrap();
    let mut panel = serde_json::to_vec(&panel).unwrap();
    panel.extend_from_slice(b"\n\n");
    fixture.write(&format!("{bundle}/ui/inspection-panel-v2.json"), &panel);
    std::fs::remove_file(fixture.root().join(bundle).join("ui/inspection-panel.json")).unwrap();
    std::fs::remove_file(
        fixture
            .root()
            .join(bundle)
            .join("hooks/before-complete.wasm"),
    )
    .unwrap();
    fixture.edit_json(&format!("{bundle}/manifest.json"), |manifest| {
        manifest["version"] = json!("1.0.1");
        manifest["ui"]["job.details.sidebar"]["path"] = json!("ui/inspection-panel-v2.json");
        manifest["logic"] = json!({});
    });
    fixture.refresh_digests();
    artifact_from(&fixture, "1.0.1")
}

/// Every file of the fixture bundle as an artifact of version `version`.
#[must_use]
pub fn artifact_from(fixture: &Fixture, version: &str) -> Artifact {
    let dir = fixture.root().join(support::BUNDLE);
    let mut files = BTreeMap::new();
    collect(&dir, &dir, &mut files);
    let entries: BTreeMap<String, BlobRef> = files
        .iter()
        .map(|(path, bytes)| {
            (
                path.clone(),
                BlobRef {
                    digest: digest_bytes(bytes).as_str().to_owned(),
                    size: bytes.len() as u64,
                },
            )
        })
        .collect();
    let manifest_ref = &entries["manifest.json"];
    let manifest: FeatureManifest = decode(&files["manifest.json"]).unwrap();
    let report = b"{\"protocol\":1}";
    let descriptor = ArtifactDescriptor {
        protocol: 1,
        app: APP.to_owned(),
        feature: FEATURE.to_owned(),
        version: version.to_owned(),
        manifest: ManifestRef {
            path: "manifest.json".to_owned(),
            digest: manifest_ref.digest.clone(),
            size: manifest_ref.size,
        },
        files: entries,
        source: DigestRef {
            digest: digest_bytes(b"source").as_str().to_owned(),
        },
        contract: DigestRef {
            digest: digest_bytes(&contract_bytes(fixture)).as_str().to_owned(),
        },
        build: BuildProvenance {
            build_run_id: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d".to_owned(),
            report: BlobRef {
                digest: digest_bytes(report).as_str().to_owned(),
                size: report.len() as u64,
            },
            toolchain: BTreeMap::from([("guest-sdk".to_owned(), "0.0.0".to_owned())]),
        },
    };
    Artifact {
        files,
        descriptor,
        manifest,
    }
}

fn collect(root: &Path, dir: &Path, files: &mut BTreeMap<String, Vec<u8>>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        if path.is_dir() {
            collect(root, &path, files);
        } else {
            let relative = path
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .into_owned();
            files.insert(relative, std::fs::read(&path).unwrap());
        }
    }
}

/// One installation of a snapshot: tenant, artifact, grants.
pub struct Install<'a> {
    pub tenant: &'a str,
    pub artifact: &'a Artifact,
    pub grants: &'a [&'a str],
}

/// What a snapshot generation is made of.
pub struct SnapshotSpec<'a> {
    pub generation: u64,
    pub environment_id: &'a str,
    pub issued_at: UnixSeconds,
    pub lease: i64,
    pub contract: &'a [u8],
    pub installs: Vec<Install<'a>>,
}

impl<'a> SnapshotSpec<'a> {
    /// Generation `generation` for [`ENV_ID`], issued at `now` with [`LEASE`].
    #[must_use]
    pub fn new(
        generation: u64,
        now: UnixSeconds,
        contract: &'a [u8],
        installs: Vec<Install<'a>>,
    ) -> Self {
        Self {
            generation,
            environment_id: ENV_ID,
            issued_at: now,
            lease: LEASE,
            contract,
            installs,
        }
    }

    /// The snapshot payload.
    #[must_use]
    pub fn payload(&self) -> InstallationSnapshot {
        let mut installations: Vec<SnapshotInstallation> = self
            .installs
            .iter()
            .map(|install| SnapshotInstallation {
                tenant: install.tenant.to_owned(),
                feature: install.artifact.descriptor.feature.clone(),
                artifact: install.artifact.digest(),
                grants: install.grants.iter().map(|g| (*g).to_owned()).collect(),
                collections: Vec::new(),
                collection_operations: None,
            })
            .collect();
        installations.sort_by(|a, b| (&a.tenant, &a.feature).cmp(&(&b.tenant, &b.feature)));
        let artifacts: BTreeSet<String> =
            installations.iter().map(|i| i.artifact.clone()).collect();
        InstallationSnapshot {
            protocol: 1,
            app: APP.to_owned(),
            environment: EnvironmentRef {
                id: self.environment_id.to_owned(),
                name: ENV_NAME.to_owned(),
            },
            generation: self.generation,
            issued_at: format_utc_seconds(self.issued_at).unwrap(),
            not_after: format_utc_seconds(self.issued_at + self.lease).unwrap(),
            contract: DigestRef {
                digest: digest_bytes(self.contract).as_str().to_owned(),
            },
            artifacts: artifacts.into_iter().collect(),
            installations,
        }
    }

    /// The signed `runtime-sync-response` bytes.
    #[must_use]
    pub fn sign(&self, keys: &Keys) -> Vec<u8> {
        self.sign_snapshot(&self.payload(), keys)
    }

    /// The signed `runtime-sync-response` bytes of `snapshot` (this spec's payload, edited), with
    /// the index derived from it and this spec's artifacts.
    #[must_use]
    pub fn sign_snapshot(&self, snapshot: &InstallationSnapshot, keys: &Keys) -> Vec<u8> {
        let manifests: BTreeMap<String, FeatureManifest> = self
            .installs
            .iter()
            .map(|install| (install.artifact.digest(), install.artifact.manifest.clone()))
            .collect();
        let index = installation_index_for(snapshot, &manifests).unwrap();
        sync_response(
            &keys.online.sign(snapshot).unwrap(),
            &keys.online.sign(&index).unwrap(),
        )
    }
}

/// `{"snapshot": …, "index": …}`.
#[must_use]
pub fn sync_response(snapshot: &SignedEnvelope, index: &SignedEnvelope) -> Vec<u8> {
    serde_json::to_vec(&json!({ "snapshot": snapshot, "index": index })).unwrap()
}

/// The signed artifact envelope bytes.
#[must_use]
pub fn sign_artifact(keys: &Keys, artifact: &Artifact) -> Vec<u8> {
    serde_json::to_vec(&keys.online.sign(&artifact.descriptor).unwrap()).unwrap()
}
