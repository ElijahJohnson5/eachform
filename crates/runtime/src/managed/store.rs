//! The managed-mode cache directory: what the runtime persists across restarts.
//!
//! ```text
//! <cache-dir>/                      0700, owned by the runtime's user
//!   instance-id                     stable id reported in every ack
//!   state.json                      {"active": G, "previous": P, "highest": {generation, snapshot}}
//!   generations/<G>/sync.json       the runtime-sync-response bytes of generation G
//!   artifacts/<hex>.json            signed artifact envelopes, by artifact digest
//!   blobs/<hex>                     artifact files and contracts, by sha256 of their bytes
//!   staging/<G>/                    scratch while generation G is verified; wiped at start
//! ```
//!
//! Every file is written to a temporary name in its directory, synced, renamed into place, and
//! the directory synced, so a crash leaves either the old or the new file. Nothing read from
//! here is trusted: [`super::Syncer`] re-verifies signatures, digests, the environment and the
//! lease of everything it restores. Only the active and previous generations (and the
//! artifacts and blobs they reference) are kept; [`Store::collect_garbage`] removes the rest.

use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Largest `state.json` and `instance-id`.
const MAX_SMALL_FILE: u64 = 4096;

/// Persisted pointers: which generations are active and previous, and the highest generation
/// ever activated (with its snapshot digest), the replay floor.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pointers {
    /// Active generation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<u64>,
    /// Generation active before it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<u64>,
    /// Highest generation ever activated and its snapshot object digest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highest: Option<Marker>,
}

/// A generation and its snapshot object digest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Marker {
    /// Generation.
    pub generation: u64,
    /// Snapshot object digest.
    pub snapshot: String,
}

/// The cache directory.
#[derive(Debug, Clone)]
pub struct Store {
    root: PathBuf,
}

impl Store {
    /// Opens (creating it 0700 if needed) the cache directory and wipes `staging/`. Refuses a
    /// directory owned by another user or writable by group or others, and tightens an
    /// existing one of ours to 0700.
    ///
    /// # Errors
    ///
    /// The directory cannot be created or used, or is not safe.
    pub fn open(root: &Path) -> Result<Self, String> {
        if !root.exists() {
            create_private_dir(root)?;
        }
        let metadata =
            fs::symlink_metadata(root).map_err(|e| format!("cache dir {}: {e}", root.display()))?;
        if !metadata.is_dir() {
            return Err(format!("cache dir {} is not a directory", root.display()));
        }
        check_private(root, &metadata)?;
        let store = Self {
            root: root.to_path_buf(),
        };
        for dir in ["generations", "artifacts", "blobs"] {
            store.ensure_dir(&store.root.join(dir))?;
        }
        let staging = store.root.join("staging");
        if staging.exists() {
            fs::remove_dir_all(&staging).map_err(|e| format!("staging: {e}"))?;
        }
        store.ensure_dir(&staging)?;
        Ok(store)
    }

    /// The cache directory.
    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The persisted instance id, created on first use.
    ///
    /// # Errors
    ///
    /// The file cannot be read or written, or holds something that is not an id.
    pub fn instance_id(&self, generate: impl FnOnce() -> String) -> Result<String, String> {
        let path = self.root.join("instance-id");
        if path.exists() {
            let bytes = read_capped(&path, MAX_SMALL_FILE)?;
            let id = String::from_utf8(bytes).map_err(|_| "instance-id is not UTF-8")?;
            let id = id.trim();
            if !is_instance_id(id) {
                return Err("instance-id is malformed".into());
            }
            return Ok(id.to_owned());
        }
        let id = generate();
        self.write_atomic(&path, id.as_bytes())?;
        Ok(id)
    }

    /// The persisted pointers (default when none were written).
    ///
    /// # Errors
    ///
    /// The file exists but cannot be read or parsed.
    pub fn pointers(&self) -> Result<Pointers, String> {
        let path = self.root.join("state.json");
        if !path.exists() {
            return Ok(Pointers::default());
        }
        let bytes = read_capped(&path, MAX_SMALL_FILE)?;
        serde_json::from_slice(&bytes).map_err(|e| format!("state.json: {e}"))
    }

    /// Persists the pointers.
    ///
    /// # Errors
    ///
    /// The file cannot be written.
    pub fn set_pointers(&self, pointers: &Pointers) -> Result<(), String> {
        let bytes = serde_json::to_vec(pointers).map_err(|e| e.to_string())?;
        self.write_atomic(&self.root.join("state.json"), &bytes)
    }

    /// The sync response bytes of `generation`, if persisted.
    ///
    /// # Errors
    ///
    /// The file exists but cannot be read within `max_bytes`.
    pub fn sync_response(
        &self,
        generation: u64,
        max_bytes: usize,
    ) -> Result<Option<Vec<u8>>, String> {
        let path = self.generation_dir(generation).join("sync.json");
        if !path.exists() {
            return Ok(None);
        }
        read_capped(&path, max_bytes as u64).map(Some)
    }

    /// Persists the sync response bytes of `generation`.
    ///
    /// # Errors
    ///
    /// The file cannot be written.
    pub fn put_sync_response(&self, generation: u64, bytes: &[u8]) -> Result<(), String> {
        let dir = self.generation_dir(generation);
        self.ensure_dir(&dir)?;
        self.write_atomic(&dir.join("sync.json"), bytes)
    }

    /// A signed artifact envelope by artifact digest (`sha256:<hex>`), if held.
    ///
    /// # Errors
    ///
    /// The digest is malformed, or the file exists but cannot be read within `max_bytes`.
    pub fn artifact(&self, digest: &str, max_bytes: usize) -> Result<Option<Vec<u8>>, String> {
        let path = self.artifact_path(digest)?;
        if !path.exists() {
            return Ok(None);
        }
        read_capped(&path, max_bytes as u64).map(Some)
    }

    /// Stores a verified artifact envelope.
    ///
    /// # Errors
    ///
    /// The digest is malformed or the file cannot be written.
    pub fn put_artifact(&self, digest: &str, bytes: &[u8]) -> Result<(), String> {
        self.write_atomic(&self.artifact_path(digest)?, bytes)
    }

    /// Whether a blob with this digest is held (its content is checked when read).
    #[must_use]
    pub fn has_blob(&self, digest: &str) -> bool {
        self.blob_path(digest).is_ok_and(|path| path.exists())
    }

    /// A blob's bytes, at most `max_bytes`. The caller checks the digest.
    ///
    /// # Errors
    ///
    /// The digest is malformed, the blob is missing, or it cannot be read within `max_bytes`.
    pub fn blob(&self, digest: &str, max_bytes: u64) -> Result<Vec<u8>, String> {
        read_capped(&self.blob_path(digest)?, max_bytes)
    }

    /// Stores a blob whose digest and size the caller checked.
    ///
    /// # Errors
    ///
    /// The digest is malformed or the file cannot be written.
    pub fn put_blob(&self, digest: &str, bytes: &[u8]) -> Result<(), String> {
        self.write_atomic(&self.blob_path(digest)?, bytes)
    }

    /// A fresh, empty staging directory for `generation`.
    ///
    /// # Errors
    ///
    /// The directory cannot be replaced.
    pub fn staging(&self, generation: u64) -> Result<PathBuf, String> {
        let dir = self.root.join("staging").join(generation.to_string());
        if dir.exists() {
            fs::remove_dir_all(&dir).map_err(|e| format!("staging: {e}"))?;
        }
        self.ensure_dir(&dir)?;
        Ok(dir)
    }

    /// Removes a staging directory (best effort).
    pub fn drop_staging(&self, dir: &Path) {
        if dir.starts_with(self.root.join("staging")) {
            let _ignored = fs::remove_dir_all(dir);
        }
    }

    /// Keeps only the listed generations, artifacts and blobs (digests `sha256:<hex>`).
    /// Best effort: a file that cannot be removed is logged and kept.
    pub fn collect_garbage(
        &self,
        generations: &BTreeSet<u64>,
        artifacts: &BTreeSet<String>,
        blobs: &BTreeSet<String>,
    ) {
        let keep_hex = |digests: &BTreeSet<String>| -> BTreeSet<String> {
            digests
                .iter()
                .filter_map(|digest| hex_of(digest).map(str::to_owned))
                .collect()
        };
        let artifacts = keep_hex(artifacts);
        let blobs = keep_hex(blobs);
        let sweep = |dir: &str, keep: &dyn Fn(&str) -> bool| {
            let Ok(entries) = fs::read_dir(self.root.join(dir)) else {
                return;
            };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if keep(&name) {
                    continue;
                }
                let path = entry.path();
                let removed = if path.is_dir() {
                    fs::remove_dir_all(&path)
                } else {
                    fs::remove_file(&path)
                };
                if let Err(error) = removed {
                    tracing::warn!(path = %path.display(), %error, "cache garbage collection failed");
                }
            }
        };
        sweep("generations", &|name| {
            name.parse::<u64>()
                .is_ok_and(|generation| generations.contains(&generation))
        });
        sweep("artifacts", &|name| {
            name.strip_suffix(".json")
                .is_some_and(|hex| artifacts.contains(hex))
        });
        sweep("blobs", &|name| blobs.contains(name));
    }

    fn generation_dir(&self, generation: u64) -> PathBuf {
        self.root.join("generations").join(generation.to_string())
    }

    fn artifact_path(&self, digest: &str) -> Result<PathBuf, String> {
        let hex = hex_of(digest).ok_or_else(|| format!("malformed digest `{digest}`"))?;
        Ok(self.root.join("artifacts").join(format!("{hex}.json")))
    }

    fn blob_path(&self, digest: &str) -> Result<PathBuf, String> {
        let hex = hex_of(digest).ok_or_else(|| format!("malformed digest `{digest}`"))?;
        Ok(self.root.join("blobs").join(hex))
    }

    fn ensure_dir(&self, dir: &Path) -> Result<(), String> {
        if !dir.exists() {
            create_private_dir(dir)?;
        }
        Ok(())
    }

    /// Writes `bytes` to `path` atomically: temporary file in the same directory, fsync,
    /// rename, fsync of the directory.
    fn write_atomic(&self, path: &Path, bytes: &[u8]) -> Result<(), String> {
        let dir = path
            .parent()
            .ok_or_else(|| format!("{}: no parent", path.display()))?;
        let name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let temporary = dir.join(format!(".{name}.{}.tmp", super::random_hex(8)));
        let written = (|| -> std::io::Result<()> {
            let mut file = private_file(&temporary)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            fs::rename(&temporary, path)?;
            File::open(dir)?.sync_all()
        })();
        if let Err(error) = written {
            let _ignored = fs::remove_file(&temporary);
            return Err(format!("{}: {error}", path.display()));
        }
        Ok(())
    }
}

/// `sha256:<64 lower-case hex>` → the hex.
fn hex_of(digest: &str) -> Option<&str> {
    digest.strip_prefix("sha256:").filter(|hex| {
        hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// An instance id: `opaqueId`-compatible and accepted by the control plane.
pub(crate) fn is_instance_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn read_capped(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let metadata = file
        .metadata()
        .map_err(|e| format!("{}: {e}", path.display()))?;
    if !metadata.is_file() {
        return Err(format!("{}: not a regular file", path.display()));
    }
    let mut bytes = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    if bytes.len() as u64 > max_bytes {
        return Err(format!("{}: larger than {max_bytes} bytes", path.display()));
    }
    Ok(bytes)
}

#[cfg(unix)]
fn create_private_dir(dir: &Path) -> Result<(), String> {
    use std::os::unix::fs::DirBuilderExt as _;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
        .map_err(|e| format!("{}: {e}", dir.display()))
}

#[cfg(not(unix))]
fn create_private_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))
}

#[cfg(unix)]
fn private_file(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt as _;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

#[cfg(not(unix))]
fn private_file(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().write(true).create_new(true).open(path)
}

/// The cache dir must be ours and not writable by group or others; it is then set to 0700.
#[cfg(unix)]
fn check_private(root: &Path, metadata: &fs::Metadata) -> Result<(), String> {
    use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
    let euid = rustix::process::geteuid().as_raw();
    if metadata.uid() != euid {
        return Err(format!(
            "cache dir {} is owned by uid {}, not by this runtime (uid {euid})",
            root.display(),
            metadata.uid()
        ));
    }
    if metadata.mode() & 0o022 != 0 {
        return Err(format!(
            "cache dir {} is writable by group or others (mode {:o}); use 0700",
            root.display(),
            metadata.mode() & 0o7777
        ));
    }
    if metadata.mode() & 0o777 != 0o700 {
        fs::set_permissions(root, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("cache dir {}: {e}", root.display()))?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn check_private(_root: &Path, _metadata: &fs::Metadata) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn the_cache_dir_is_private() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("cache");
        let store = Store::open(&root).unwrap();
        let mode = fs::metadata(&root).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
        let id = store.instance_id(|| "rt-1".into()).unwrap();
        assert_eq!(store.instance_id(|| "rt-2".into()).unwrap(), id);

        fs::set_permissions(&root, fs::Permissions::from_mode(0o770)).unwrap();
        let error = Store::open(&root).unwrap_err();
        assert!(error.contains("writable by group"), "{error}");
        fs::set_permissions(&root, fs::Permissions::from_mode(0o750)).unwrap();
        Store::open(&root).unwrap();
        let mode = fs::metadata(&root).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700, "tightened");
    }

    #[test]
    fn pointers_blobs_and_garbage_collection() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("cache")).unwrap();
        assert_eq!(store.pointers().unwrap(), Pointers::default());
        let pointers = Pointers {
            active: Some(3),
            previous: Some(2),
            highest: Some(Marker {
                generation: 3,
                snapshot: format!("sha256:{}", "a".repeat(64)),
            }),
        };
        store.set_pointers(&pointers).unwrap();
        assert_eq!(store.pointers().unwrap(), pointers);

        let keep = format!("sha256:{}", "1".repeat(64));
        let drop = format!("sha256:{}", "2".repeat(64));
        store.put_blob(&keep, b"keep").unwrap();
        store.put_blob(&drop, b"drop").unwrap();
        store.put_artifact(&drop, b"{}").unwrap();
        for generation in 1..=3 {
            store.put_sync_response(generation, b"{}").unwrap();
        }
        assert!(store.blob("sha256:nothex", 10).is_err());
        assert!(store.blob(&keep, 2).is_err(), "size cap");
        store.collect_garbage(
            &BTreeSet::from([2, 3]),
            &BTreeSet::new(),
            &BTreeSet::from([keep.clone()]),
        );
        assert!(store.has_blob(&keep) && !store.has_blob(&drop));
        assert!(store.artifact(&drop, 100).unwrap().is_none());
        assert!(store.sync_response(1, 100).unwrap().is_none());
        assert!(store.sync_response(3, 100).unwrap().is_some());
        let leftovers: Vec<_> = fs::read_dir(store.root().join("blobs")).unwrap().collect();
        assert_eq!(leftovers.len(), 1, "no temporary files left");
    }
}
