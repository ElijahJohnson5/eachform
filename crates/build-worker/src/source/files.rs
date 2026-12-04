//! Packing a feature directory and writing a bundle's files out, never through a link or an
//! existing path.

use std::collections::BTreeMap;
use std::path::Path;

use super::paths::{check_layout, check_path, check_path_syntax};
use super::{MAX_DEPTH, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES};
use crate::diag::Diagnostic;

/// Writes `files` (paths checked with [`check_path_syntax`]) below the existing, empty `dir`:
/// directories `0755`, files `0644` and created new (never through an existing path).
///
/// # Errors
///
/// The first I/O error, or a path that fails the path rules.
pub fn write_tree(dir: &Path, files: &BTreeMap<String, Vec<u8>>) -> std::io::Result<()> {
    for (path, bytes) in files {
        check_path_syntax(path).map_err(std::io::Error::other)?;
        let target = dir.join(path);
        if let Some(parent) = target.parent() {
            create_dirs(dir, parent)?;
        }
        write_new_file(&target, bytes)?;
    }
    Ok(())
}

/// Whether the directory packer takes `path` (after the skip rules).
fn packable(path: &str) -> bool {
    check_path(path).is_ok() && check_layout(path).is_ok()
}

pub(super) fn walk(
    root: &Path,
    prefix: &str,
    depth: usize,
    files: &mut BTreeMap<String, Vec<u8>>,
    errors: &mut Vec<Diagnostic>,
    total: &mut usize,
) {
    let dir = if prefix.is_empty() {
        root.to_path_buf()
    } else {
        root.join(prefix)
    };
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) => {
            errors.push(Diagnostic::error(
                "source.unreadable",
                format!("cannot read directory `{prefix}`: {}", e.kind()),
            ));
            return;
        }
    };
    let mut names: Vec<_> = entries.filter_map(Result::ok).collect();
    names.sort_by_key(std::fs::DirEntry::file_name);
    for entry in names {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if name.starts_with('.') || name == "node_modules" || name == "dist" {
            continue;
        }
        let path = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            if depth + 1 < MAX_DEPTH {
                walk(root, &path, depth + 1, files, errors, total);
            }
            continue;
        }
        if name.ends_with(".test.ts") || !packable(&path) {
            continue;
        }
        if !kind.is_file() {
            errors.push(
                Diagnostic::error(
                    "source.not_regular_file",
                    "symlinks and special files are not packed",
                )
                .in_file(&path),
            );
            continue;
        }
        if files.len() >= MAX_FILES || *total > MAX_TOTAL_BYTES {
            errors.push(Diagnostic::error(
                "source.too_large",
                format!("more than {MAX_FILES} files or {MAX_TOTAL_BYTES} bytes to pack"),
            ));
            return;
        }
        match read_capped(&root.join(&path), MAX_FILE_BYTES) {
            Ok(bytes) => {
                *total += bytes.len();
                files.insert(path, bytes);
            }
            Err(message) => {
                errors.push(Diagnostic::error("source.unreadable", message).in_file(&path));
            }
        }
    }
}

/// Reads a regular file without following a final symlink, at most `max` bytes.
fn read_capped(path: &Path, max: usize) -> Result<Vec<u8>, String> {
    use std::io::Read as _;
    let file = open_no_follow(path).map_err(|e| format!("cannot open: {}", e.kind()))?;
    let metadata = file
        .metadata()
        .map_err(|e| format!("cannot stat: {}", e.kind()))?;
    if !metadata.is_file() {
        return Err("not a regular file".into());
    }
    let mut bytes = Vec::new();
    file.take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("cannot read: {}", e.kind()))?;
    if bytes.len() > max {
        return Err(format!("larger than {max} bytes"));
    }
    Ok(bytes)
}

/// Opens `path` read-only without following a final symlink and without blocking on FIFOs.
#[cfg(unix)]
pub(crate) fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    use rustix::fs::{Mode, OFlags};
    let flags =
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC | OFlags::NOCTTY;
    Ok(std::fs::File::from(rustix::fs::open(
        path,
        flags,
        Mode::empty(),
    )?))
}

#[cfg(not(unix))]
pub(crate) fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::File::open(path)
}

/// Creates `dir` and its parents below `root`, each `0755`.
fn create_dirs(root: &Path, dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        builder.mode(0o755);
    }
    if !dir.starts_with(root) {
        return Err(std::io::Error::other("directory outside the source root"));
    }
    builder.create(dir)
}

/// Creates a new file (never through an existing path or symlink), mode `0644`.
fn write_new_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o644);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}
