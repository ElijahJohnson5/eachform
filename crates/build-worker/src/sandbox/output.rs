//! The output directory of a run: created fresh, removed without following links, and
//! collected strictly (regular files only, expected names, within caps).

use std::collections::{BTreeMap, BTreeSet};
use std::io::Read as _;
use std::path::{Path, PathBuf};

use super::config::{OutputLimits, SandboxError};
use super::container::set_mode;
use crate::diag::Diagnostic;

/// A fresh output directory for one run, removed on drop.
#[derive(Debug)]
pub struct OutputDir {
    parent: tempfile::TempDir,
    out: PathBuf,
}

impl OutputDir {
    /// `<tmp>/p3b-out-*/out`: `0777` so the build user can write it, inside a `0700` parent so
    /// nobody else on the host can reach it, with the given empty subdirectories.
    ///
    /// # Errors
    ///
    /// Local I/O.
    pub fn new(subdirs: &[&str]) -> Result<Self, SandboxError> {
        let io = |e: std::io::Error| SandboxError::Io(format!("output directory: {e}"));
        let parent = tempfile::Builder::new()
            .prefix("p3b-out-")
            .tempdir()
            .map_err(io)?;
        let out = parent.path().join("out");
        std::fs::create_dir(&out).map_err(io)?;
        set_mode(&out, 0o777)?;
        for sub in subdirs {
            let dir = out.join(sub);
            std::fs::create_dir(&dir).map_err(io)?;
            set_mode(&dir, 0o777)?;
        }
        Ok(Self { parent, out })
    }

    /// The directory to mount at `/out`.
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.out
    }
}

impl Drop for OutputDir {
    fn drop(&mut self) {
        // The build may have removed permissions from directories it owns (same uid), at any
        // depth: remove the tree with a walk that restores them and never follows a link.
        if let Err(error) = remove_tree(self.parent.path()) {
            tracing::error!(
                path = %self.parent.path().display(),
                %error,
                "a build's output directory could not be removed; it stays on the worker's disk"
            );
        }
    }
}

/// Removes the directory tree at `path` (P3X-5): depth-unlimited and without recursion, holding
/// one directory descriptor at a time. Every directory is opened with
/// `O_DIRECTORY | O_NOFOLLOW` relative to its parent's descriptor and made `0700` (`fchmod`)
/// before it is read; entries are classified with `lstat` semantics (`AT_SYMLINK_NOFOLLOW`), so
/// a symlink is unlinked, never followed. The walk returns to a parent through its `..` entry.
///
/// The tree is static (the container that wrote it has exited and been removed), so the
/// `chmodat` of a directory that its owner made unreadable (after `lstat` confirmed it is a
/// directory) does not race with a swap for a link.
///
/// # Errors
///
/// The first I/O error; whatever could be removed is gone.
pub fn remove_tree(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        remove_tree_unix(path)
    }
    #[cfg(not(unix))]
    {
        std::fs::remove_dir_all(path)
    }
}

#[cfg(unix)]
fn remove_tree_unix(path: &Path) -> std::io::Result<()> {
    use rustix::fs::{AtFlags, CWD, Mode};

    let owner_only = Mode::RWXU;
    match rustix::fs::statat(CWD, path, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) if is_dir(&stat) => {}
        Ok(_) => return std::fs::remove_file(path),
        Err(rustix::io::Errno::NOENT) => return Ok(()),
        Err(error) => return Err(error.into()),
    }
    let mut dir = open_dir(CWD, path)?;
    let mut names: Vec<std::ffi::CString> = Vec::new();
    loop {
        rustix::fs::fchmod(&dir, owner_only)?;
        if let Some(child) = clear_files(&dir)? {
            let next = open_dir(&dir, child.as_c_str())?;
            names.push(child);
            dir = next;
            continue;
        }
        let Some(name) = names.pop() else {
            break;
        };
        let parent = open_dir(&dir, c"..")?;
        rustix::fs::unlinkat(&parent, name.as_c_str(), AtFlags::REMOVEDIR)?;
        dir = parent;
    }
    drop(dir);
    std::fs::remove_dir(path)
}

#[cfg(unix)]
fn is_dir(stat: &rustix::fs::Stat) -> bool {
    rustix::fs::FileType::from_raw_mode(stat.st_mode) == rustix::fs::FileType::Directory
}

/// Opens directory `name` under `parent` without following a link. A directory its owner made
/// unreadable is made `0700` first (`lstat` checks it is a directory).
#[cfg(unix)]
fn open_dir<P: rustix::path::Arg + Copy>(
    parent: impl rustix::fd::AsFd + Copy,
    name: P,
) -> std::io::Result<rustix::fd::OwnedFd> {
    use rustix::fs::{AtFlags, Mode, OFlags};

    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    match rustix::fs::openat(parent, name, flags, Mode::empty()) {
        Err(rustix::io::Errno::ACCESS) => {
            let stat = rustix::fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?;
            if !is_dir(&stat) {
                return Err(rustix::io::Errno::NOTDIR.into());
            }
            rustix::fs::chmodat(parent, name, Mode::RWXU, AtFlags::empty())?;
            Ok(rustix::fs::openat(parent, name, flags, Mode::empty())?)
        }
        other => Ok(other?),
    }
}

/// Unlinks every non-directory entry of `dir` (links included, never followed) and returns the
/// name of one subdirectory, if any is left.
#[cfg(unix)]
fn clear_files(dir: &rustix::fd::OwnedFd) -> std::io::Result<Option<std::ffi::CString>> {
    use rustix::fs::AtFlags;

    let mut subdirectory = None;
    for entry in rustix::fs::Dir::read_from(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        if name == c"." || name == c".." {
            continue;
        }
        let stat = rustix::fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
        if is_dir(&stat) {
            if subdirectory.is_none() {
                subdirectory = Some(name.to_owned());
            }
        } else {
            rustix::fs::unlinkat(dir, name, AtFlags::empty())?;
        }
    }
    Ok(subdirectory)
}

/// Collects the build's output: exactly the `expected` relative paths, each a regular file.
///
/// The container has exited and been removed, so the tree is static. It is walked without
/// following symlinks (every directory is checked with `lstat` before it is entered, files are
/// opened with `O_NOFOLLOW` and checked on the descriptor), and refused on: a symlink, a hard
/// link (`nlink > 1`), a special file, an unexpected or missing name, more than
/// [`OutputLimits::max_entries`] entries, nesting deeper than [`OutputLimits::max_depth`], or
/// a file or total size over the caps.
///
/// # Errors
///
/// Every violation found, as `output.*` diagnostics (names sanitized).
pub fn collect_output(
    out: &Path,
    expected: &BTreeSet<String>,
    limits: OutputLimits,
) -> Result<BTreeMap<String, Vec<u8>>, Vec<Diagnostic>> {
    let mut found = BTreeMap::new();
    let mut errors = Vec::new();
    let mut entries = 0usize;
    let mut total = 0u64;
    let mut stack = vec![(out.to_path_buf(), String::new(), 0usize)];
    while let Some((dir, prefix, depth)) = stack.pop() {
        let listing = match std::fs::read_dir(&dir) {
            Ok(listing) => listing,
            Err(e) => {
                errors.push(Diagnostic::error(
                    "output.unreadable",
                    format!("cannot list the output: {}", e.kind()),
                ));
                continue;
            }
        };
        for entry in listing {
            entries += 1;
            if entries > limits.max_entries {
                errors.push(Diagnostic::error(
                    "output.too_many_files",
                    format!("the build wrote more than {} entries", limits.max_entries),
                ));
                return Err(errors);
            }
            let Ok(entry) = entry else { continue };
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                errors.push(Diagnostic::error(
                    "output.unexpected",
                    "an output name is not UTF-8",
                ));
                continue;
            };
            let rel = if prefix.is_empty() {
                name.to_owned()
            } else {
                format!("{prefix}/{name}")
            };
            let path = entry.path();
            let metadata = match std::fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(e) => {
                    errors.push(
                        Diagnostic::error(
                            "output.unreadable",
                            format!("cannot stat: {}", e.kind()),
                        )
                        .in_file(&rel),
                    );
                    continue;
                }
            };
            let kind = metadata.file_type();
            if kind.is_symlink() {
                errors.push(
                    Diagnostic::error("output.symlink", "the build wrote a symlink").in_file(&rel),
                );
            } else if kind.is_dir() {
                if depth + 1 > limits.max_depth {
                    errors.push(
                        Diagnostic::error("output.too_deep", "the build wrote nested directories")
                            .in_file(&rel),
                    );
                } else {
                    stack.push((path, rel, depth + 1));
                }
            } else if !kind.is_file() {
                errors.push(
                    Diagnostic::error("output.special_file", "the build wrote a special file")
                        .in_file(&rel),
                );
            } else if link_count(&metadata) > 1 {
                errors.push(
                    Diagnostic::error("output.hardlink", "the build wrote a hard link")
                        .in_file(&rel),
                );
            } else if !expected.contains(&rel) {
                errors.push(
                    Diagnostic::error("output.unexpected", "the build wrote an unexpected file")
                        .in_file(&rel),
                );
            } else if metadata.len() > limits.max_file_bytes {
                errors.push(
                    Diagnostic::error(
                        "output.too_large",
                        format!(
                            "{} bytes, at most {} are allowed",
                            metadata.len(),
                            limits.max_file_bytes
                        ),
                    )
                    .in_file(&rel),
                );
            } else {
                total = total.saturating_add(metadata.len());
                if total > limits.max_total_bytes {
                    errors.push(Diagnostic::error(
                        "output.too_large",
                        format!("more than {} bytes of output", limits.max_total_bytes),
                    ));
                    return Err(errors);
                }
                match read_regular(&path, &metadata, limits.max_file_bytes) {
                    Ok(bytes) => {
                        found.insert(rel, bytes);
                    }
                    Err(message) => {
                        errors.push(Diagnostic::error("output.unreadable", message).in_file(&rel))
                    }
                }
            }
        }
    }
    for missing in expected.iter().filter(|path| !found.contains_key(*path)) {
        if errors.is_empty() {
            errors.push(
                Diagnostic::error("output.missing", "the build did not produce this file")
                    .in_file(missing),
            );
        }
    }
    if errors.is_empty() {
        Ok(found)
    } else {
        Err(errors)
    }
}

/// Reads a file already `lstat`ed as regular, checking the descriptor is the same file.
fn read_regular(path: &Path, expected: &std::fs::Metadata, max: u64) -> Result<Vec<u8>, String> {
    let file =
        crate::source::open_no_follow(path).map_err(|e| format!("cannot open: {}", e.kind()))?;
    let opened = file
        .metadata()
        .map_err(|e| format!("cannot stat: {}", e.kind()))?;
    if !opened.is_file() || !same_file(expected, &opened) || link_count(&opened) > 1 {
        return Err("changed while it was read".into());
    }
    let mut bytes = Vec::new();
    file.take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("cannot read: {}", e.kind()))?;
    if bytes.len() as u64 > max {
        return Err(format!("larger than {max} bytes"));
    }
    Ok(bytes)
}

#[cfg(unix)]
fn link_count(metadata: &std::fs::Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt as _;
    metadata.nlink()
}

#[cfg(not(unix))]
fn link_count(_metadata: &std::fs::Metadata) -> u64 {
    1
}

#[cfg(unix)]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    a.dev() == b.dev() && a.ino() == b.ino()
}

#[cfg(not(unix))]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    a.len() == b.len()
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::*;

    fn expected(paths: &[&str]) -> BTreeSet<String> {
        paths.iter().map(|p| (*p).to_owned()).collect()
    }

    /// P3X-5: removal goes as deep as the build nested, restores permissions the build took
    /// away at any depth, and unlinks symlinks without following them.
    #[cfg(unix)]
    #[test]
    fn output_dirs_are_removed_at_any_depth_without_following_links() {
        use std::os::unix::fs::PermissionsExt as _;
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("keep"), b"not the build's").unwrap();
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let outside_mode = mode(outside.path());
        let dir = OutputDir::new(&[]).unwrap();
        let parent = dir.path().parent().unwrap().to_path_buf();
        let mut deep = dir.path().to_path_buf();
        for i in 0..200 {
            deep.push(format!("d{i}"));
            std::fs::create_dir(&deep).unwrap();
            if i % 50 == 0 {
                std::os::unix::fs::symlink(outside.path(), deep.join("link")).unwrap();
                std::fs::write(deep.join("f"), b"x").unwrap();
            }
        }
        // Locked directories along the way: read-only, and one with no permissions at all.
        let locked = dir.path().join("d0/d1/d2");
        std::fs::set_permissions(&deep, std::fs::Permissions::from_mode(0o500)).unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        drop(dir);
        assert!(!parent.exists(), "{} was left behind", parent.display());
        assert!(outside.path().join("keep").exists(), "a link was followed");
        assert_eq!(
            mode(outside.path()),
            outside_mode,
            "the link target's mode was changed"
        );
    }

    #[cfg(unix)]
    #[test]
    fn output_is_collected_strictly() {
        let dir = OutputDir::new(&["hooks"]).unwrap();
        let out = dir.path();
        std::fs::write(out.join("hooks/a.wasm"), b"wasm").unwrap();
        let files =
            collect_output(out, &expected(&["hooks/a.wasm"]), OutputLimits::default()).unwrap();
        assert_eq!(files["hooks/a.wasm"], b"wasm");

        // Missing file.
        let errors = collect_output(
            out,
            &expected(&["hooks/a.wasm", "hooks/b.wasm"]),
            OutputLimits::default(),
        )
        .unwrap_err();
        assert_eq!(errors[0].code, "output.missing");

        // Symlink, hard link, unexpected file, nested directory, FIFO.
        std::os::unix::fs::symlink("/etc/passwd", out.join("hooks/link.wasm")).unwrap();
        std::fs::hard_link(out.join("hooks/a.wasm"), out.join("hooks/hard.wasm")).unwrap();
        std::fs::write(out.join("extra.txt"), b"x").unwrap();
        std::fs::create_dir_all(out.join("hooks/x/y")).unwrap();
        assert!(
            Command::new("mkfifo")
                .arg(out.join("fifo"))
                .status()
                .unwrap()
                .success()
        );
        let errors =
            collect_output(out, &expected(&["hooks/a.wasm"]), OutputLimits::default()).unwrap_err();
        let mut codes: Vec<_> = errors.iter().map(|d| d.code.as_str()).collect();
        codes.sort_unstable();
        codes.dedup();
        assert_eq!(
            codes,
            [
                "output.hardlink",
                "output.special_file",
                "output.symlink",
                "output.too_deep",
                "output.unexpected"
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn output_caps_apply() {
        let dir = OutputDir::new(&[]).unwrap();
        let out = dir.path();
        for i in 0..10 {
            std::fs::write(out.join(format!("f{i}")), b"x").unwrap();
        }
        let limits = OutputLimits {
            max_entries: 5,
            ..OutputLimits::default()
        };
        let errors = collect_output(out, &expected(&[]), limits).unwrap_err();
        assert!(errors.iter().any(|d| d.code == "output.too_many_files"));

        let dir = OutputDir::new(&[]).unwrap();
        let out = dir.path();
        std::fs::write(out.join("big.wasm"), vec![0u8; 2048]).unwrap();
        let limits = OutputLimits {
            max_file_bytes: 1024,
            ..OutputLimits::default()
        };
        let errors = collect_output(out, &expected(&["big.wasm"]), limits).unwrap_err();
        assert_eq!(errors[0].code, "output.too_large");
    }
}
