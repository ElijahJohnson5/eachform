//! Reading configured files: digest pins, paths resolved inside their directory, and regular
//! files opened without following a final symlink (rule 2).

use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use eachform_protocol::{Document, FileRef, canonical_json, digest_bytes, parse_strict};

/// A digest pin from the local config: absent pins pass (optional in v1), present ones must
/// equal the file's canonical digest.
pub(super) fn check_pin(member: &str, pin: Option<&str>, digest: &str) -> Result<(), String> {
    match pin {
        Some(pin) if pin != digest => Err(format!(
            "does not match the config's {member} (pinned {pin}, file is {digest})"
        )),
        _ => Ok(()),
    }
}

/// sha256 of a JSON file's RFC 8785 canonical form (so reformatting does not change it), or of
/// its raw bytes if it does not parse (never the case after a successful decode).
pub(super) fn json_digest(bytes: &[u8]) -> String {
    parse_strict(bytes)
        .ok()
        .and_then(|value| canonical_json(&value).ok())
        .map_or_else(|| digest_bytes(bytes), |canonical| digest_bytes(&canonical))
        .as_str()
        .to_owned()
}

/// The protocol's pre-parse byte limit of `doc`, the cap for reading its file.
pub(super) fn max_bytes(doc: Document) -> u64 {
    doc.limits().max_bytes as u64
}

/// `ui/inspection-panel.json` → `inspection-panel`.
pub(super) fn panel_id(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.split('.').next().unwrap_or(name).to_owned()
}

/// Reads a bundle file and checks it against its manifest digest.
///
/// The digest is sha256 over the raw bytes. JSON files are also accepted when the digest is over
/// their RFC 8785 canonical form, which is how `protocol/schemas/common.schema.json` defines the
/// digest of a JSON document; both bind the content.
pub(super) fn read_pinned(dir: &Path, file: &FileRef, max_bytes: u64) -> Result<Vec<u8>, String> {
    let bytes = read_inside(dir, &file.path, max_bytes)?;
    if digest_bytes(&bytes).as_str() == file.digest {
        return Ok(bytes);
    }
    let canonical = parse_strict(&bytes)
        .ok()
        .and_then(|value| canonical_json(&value).ok());
    if canonical.is_some_and(|canonical| digest_bytes(&canonical).as_str() == file.digest) {
        return Ok(bytes);
    }
    Err(format!(
        "`{}` does not match its manifest digest",
        file.path
    ))
}

/// Joins a relative path onto `base` and resolves symlinks; the result must stay inside `base`.
///
/// Every path given here has already matched the protocol's path pattern (`relativePath` in the
/// config, `bundlePath` in manifests). This function's own job is containment: only plain
/// segments, and the resolved path (after symlinks) under `base`.
pub(super) fn resolve_inside(base: &Path, relative: &str) -> Result<PathBuf, String> {
    let plain = Path::new(relative)
        .components()
        .all(|component| matches!(component, Component::Normal(_)));
    if relative.is_empty() || !plain {
        return Err(format!("`{relative}` is not a plain relative path"));
    }
    let base = std::fs::canonicalize(base).map_err(|e| format!("{}: {e}", base.display()))?;
    let path =
        std::fs::canonicalize(base.join(relative)).map_err(|e| format!("`{relative}`: {e}"))?;
    if !path.starts_with(&base) {
        return Err(format!("`{relative}` resolves outside its directory"));
    }
    Ok(path)
}

/// [`resolve_inside`] then [`read_file`].
pub(super) fn read_inside(base: &Path, relative: &str, max_bytes: u64) -> Result<Vec<u8>, String> {
    let path = resolve_inside(base, relative)?;
    read_file(base, &path, max_bytes)
}

/// Reads `path` (already resolved inside `base`) as a regular file of at most `max_bytes`.
///
/// The checks are on the opened descriptor, not on the path, so swapping a path component for
/// a symlink or a special file between resolving and opening cannot redirect or stall the read:
///
/// - Opened with `O_NOFOLLOW | O_NONBLOCK`: a final symlink fails, and a FIFO or device opens
///   without blocking (WP-P1R finding 8: a FIFO used to hang the reload forever).
/// - `fstat` on the descriptor: a regular file, at most `max_bytes` (checked again while
///   reading).
/// - Containment of the descriptor itself ([`opened_inside`]).
pub(super) fn read_file(base: &Path, path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    let file = open_no_follow(path).map_err(|e| e.to_string())?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("not a regular file".into());
    }
    if metadata.len() > max_bytes {
        return Err(format!("{} bytes, limit is {max_bytes}", metadata.len()));
    }
    opened_inside(base, path, &file, &metadata)?;
    let mut bytes = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > max_bytes {
        return Err(format!("larger than {max_bytes} bytes"));
    }
    Ok(bytes)
}

/// Opens `path` read-only without following a final symlink and without blocking.
#[cfg(unix)]
fn open_no_follow(path: &Path) -> std::io::Result<File> {
    use rustix::fs::{Mode, OFlags};
    let flags =
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC | OFlags::NOCTTY;
    Ok(File::from(rustix::fs::open(path, flags, Mode::empty())?))
}

#[cfg(not(unix))]
fn open_no_follow(path: &Path) -> std::io::Result<File> {
    File::open(path)
}

/// Checks that the opened `file` is inside `base` (canonical). Where the platform names the
/// descriptor's path (`/proc/self/fd` on Linux, `F_GETPATH` on Apple platforms), that path must
/// be inside `base`; otherwise the file at `path` must still resolve to itself and be the same
/// inode as the descriptor.
fn opened_inside(
    base: &Path,
    path: &Path,
    file: &File,
    metadata: &std::fs::Metadata,
) -> Result<(), String> {
    let outside =
        || Err("was replaced while it was opened (resolves outside its directory)".into());
    let base = std::fs::canonicalize(base).map_err(|e| format!("{}: {e}", base.display()))?;
    if let Some(opened) = descriptor_path(file) {
        return if opened.starts_with(&base) {
            Ok(())
        } else {
            outside()
        };
    }
    let resolved = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
    let current = std::fs::symlink_metadata(&resolved).map_err(|e| e.to_string())?;
    if resolved == path && resolved.starts_with(&base) && same_file(metadata, &current) {
        Ok(())
    } else {
        outside()
    }
}

#[cfg(target_os = "linux")]
fn descriptor_path(file: &File) -> Option<PathBuf> {
    use std::os::fd::AsRawFd;
    std::fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd())).ok()
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn descriptor_path(file: &File) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let path = rustix::fs::getpath(file).ok()?;
    Some(Path::new(std::ffi::OsStr::from_bytes(path.as_bytes())).to_path_buf())
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "ios")))]
fn descriptor_path(_file: &File) -> Option<PathBuf> {
    None
}

#[cfg(unix)]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.dev() == b.dev() && a.ino() == b.ino()
}

#[cfg(not(unix))]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    a.len() == b.len() && a.modified().ok() == b.modified().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn panel_ids_come_from_file_names() {
        assert_eq!(panel_id("ui/inspection-panel.json"), "inspection-panel");
        assert_eq!(panel_id("panel.json"), "panel");
    }

    #[cfg(unix)]
    #[test]
    fn paths_resolve_inside_their_base_only() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("base");
        std::fs::create_dir_all(base.join("a")).unwrap();
        std::fs::write(dir.path().join("outside"), b"x").unwrap();
        assert!(resolve_inside(&base, "a").is_ok());
        for escape in ["", "../outside", "a/../../outside", "/etc", "./a"] {
            assert!(resolve_inside(&base, escape).is_err(), "{escape}");
        }
        std::os::unix::fs::symlink(dir.path().join("outside"), base.join("link")).unwrap();
        let error = resolve_inside(&base, "link").unwrap_err();
        assert!(error.contains("outside its directory"), "{error}");
    }

    #[cfg(unix)]
    #[test]
    fn only_regular_files_inside_the_base_are_read() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let base = root.join("base");
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("file"), b"ok").unwrap();
        std::fs::write(root.join("outside"), b"secret").unwrap();
        assert_eq!(read_inside(&base, "file", 2).unwrap(), b"ok");
        assert!(read_inside(&base, "file", 1).is_err());

        // A symlink inside the base to a file inside it is resolved first, then read.
        std::os::unix::fs::symlink(base.join("file"), base.join("alias")).unwrap();
        assert_eq!(read_inside(&base, "alias", 2).unwrap(), b"ok");

        // The resolved path is opened without following a symlink: if the file was swapped for
        // one after it was resolved (simulated by calling `read_file` directly), the open fails.
        std::os::unix::fs::symlink(root.join("outside"), base.join("swapped")).unwrap();
        let error = read_file(&base, &base.join("swapped"), 100).unwrap_err();
        assert!(!error.is_empty());

        // A directory component swapped for a symlink to outside the base after resolving: the
        // open follows it, but the descriptor's own path is outside, so nothing is read.
        std::fs::create_dir_all(root.join("elsewhere")).unwrap();
        std::fs::write(root.join("elsewhere/file"), b"secret").unwrap();
        std::os::unix::fs::symlink(root.join("elsewhere"), base.join("sub")).unwrap();
        let error = read_file(&base, &base.join("sub/file"), 100).unwrap_err();
        assert!(error.contains("outside"), "{error}");

        // Special files are refused without blocking.
        let fifo = base.join("fifo");
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&fifo)
                .status()
                .unwrap()
                .success()
        );
        let error = read_inside(&base, "fifo", 100).unwrap_err();
        assert_eq!(error, "not a regular file");
        std::fs::create_dir_all(base.join("dir")).unwrap();
        assert_eq!(
            read_inside(&base, "dir", 100).unwrap_err(),
            "not a regular file"
        );
    }
}
