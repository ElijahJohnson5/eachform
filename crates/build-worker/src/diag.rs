//! Build diagnostics: bounded, sanitized messages for the build report.
//!
//! Everything a build reports can carry text from untrusted source (file names, compiler errors
//! quoting the source, output of a compromised toolchain), so every message goes through
//! [`sanitize_message`]: absolute paths are redacted (the container's `/src/` prefix is
//! stripped so source paths stay readable), control and invisible characters are escaped, and
//! the message is cut to [`MAX_MESSAGE_BYTES`]. A report holds at most [`MAX_DIAGNOSTICS`].
//! Host paths, environment variables and credentials never reach a diagnostic: the worker never
//! formats them into one, and the container has none to print.

use eachform_runtime::sandbox::sanitize_detail;
use serde::{Deserialize, Serialize};

/// Longest diagnostic message, in bytes: within the protocol's `message` limit of 500 code
/// points.
pub const MAX_MESSAGE_BYTES: usize = 500;
/// Most diagnostics in one report; later ones are dropped (and counted in a final one).
pub const MAX_DIAGNOSTICS: usize = 50;
/// Longest `file` member.
const MAX_FILE_BYTES: usize = 160;

/// How bad a diagnostic is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    /// The build failed because of it.
    Error,
    /// Suspicious, but the build can go on.
    Warning,
    /// For information.
    Info,
}

/// One message in the build report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Diagnostic {
    /// How bad it is.
    pub severity: Severity,
    /// Source-bundle path it is about, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    /// 1-based line in `file`, if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    /// Stable machine-readable code, e.g. `source.path_invalid`.
    pub code: String,
    /// Sanitized, bounded human-readable text.
    pub message: String,
}

impl Diagnostic {
    /// An error diagnostic; `message` is sanitized.
    #[must_use]
    pub fn error(code: &str, message: impl AsRef<str>) -> Self {
        Self::new(Severity::Error, code, message)
    }

    /// A warning diagnostic; `message` is sanitized.
    #[must_use]
    pub fn warning(code: &str, message: impl AsRef<str>) -> Self {
        Self::new(Severity::Warning, code, message)
    }

    /// A diagnostic of any severity; `message` is sanitized.
    #[must_use]
    pub fn new(severity: Severity, code: &str, message: impl AsRef<str>) -> Self {
        Self {
            severity,
            file: None,
            line: None,
            code: code.to_owned(),
            message: sanitize_message(message.as_ref()),
        }
    }

    /// Attaches the source file. A path that is not a protocol `bundlePath` (a hostile name
    /// with `..` segments, say) cannot be the report's `file`, so it is quoted in the message
    /// instead, sanitized like any message.
    #[must_use]
    pub fn in_file(mut self, file: &str) -> Self {
        if is_bundle_path(file) {
            self.file = Some(file.to_owned());
        } else {
            let mut message = format!("{} (path {})", self.message, sanitize_message(file));
            truncate(&mut message, MAX_MESSAGE_BYTES);
            self.message = message;
        }
        self
    }

    /// Attaches a 1-based line number (0 is ignored).
    #[must_use]
    pub fn at_line(mut self, line: u32) -> Self {
        self.line = (line >= 1).then_some(line);
        self
    }

    /// Whether this is an error.
    #[must_use]
    pub fn is_error(&self) -> bool {
        self.severity == Severity::Error
    }
}

impl From<Diagnostic> for eachform_protocol::Diagnostic {
    fn from(diagnostic: Diagnostic) -> Self {
        Self {
            severity: match diagnostic.severity {
                Severity::Error => eachform_protocol::Severity::Error,
                Severity::Warning => eachform_protocol::Severity::Warning,
                Severity::Info => eachform_protocol::Severity::Info,
            },
            file: diagnostic.file,
            line: diagnostic.line,
            column: None,
            code: diagnostic.code,
            message: diagnostic.message,
        }
    }
}

/// The protocol's `bundlePath`: `[A-Za-z0-9_-]+` runs joined by single dots, separated by `/`,
/// at most [`MAX_FILE_BYTES`] bytes here.
fn is_bundle_path(path: &str) -> bool {
    path.len() <= MAX_FILE_BYTES
        && path.split('/').all(|segment| {
            segment.split('.').all(|run| {
                !run.is_empty()
                    && run
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            })
        })
}

/// Caps a diagnostic list at [`MAX_DIAGNOSTICS`], replacing the overflow with one summary.
pub fn cap(diagnostics: &mut Vec<Diagnostic>) {
    if diagnostics.len() > MAX_DIAGNOSTICS {
        let dropped = diagnostics.len() - (MAX_DIAGNOSTICS - 1);
        diagnostics.truncate(MAX_DIAGNOSTICS - 1);
        diagnostics.push(Diagnostic::new(
            Severity::Info,
            "report.truncated",
            format!("{dropped} more diagnostics were dropped"),
        ));
    }
}

/// The container's source mount; compiler messages name files below it.
const CONTAINER_SOURCE: &str = "/src/";

/// Makes untrusted or tool-produced text safe for a report: absolute paths outside `/src` are
/// replaced by `<path>` and `/src/` is stripped, then control and invisible characters are
/// escaped and the result is cut to [`MAX_MESSAGE_BYTES`] (see
/// [`sanitize_detail`](eachform_runtime::sandbox::sanitize_detail)). Newlines become `"; "`.
#[must_use]
pub fn sanitize_message(text: &str) -> String {
    let mut redacted = String::with_capacity(text.len().min(MAX_MESSAGE_BYTES * 2));
    let mut rest = text;
    let mut previous: Option<char> = None;
    while let Some(c) = rest.chars().next() {
        let starts_path = c == '/' && previous.is_none_or(|p| !is_path_char(p));
        if starts_path {
            let end = rest
                .char_indices()
                .find(|&(_, ch)| !is_path_char(ch))
                .map_or(rest.len(), |(i, _)| i);
            let path = &rest[..end];
            if let Some(inside) = path.strip_prefix(CONTAINER_SOURCE) {
                redacted.push_str(inside);
            } else if path.len() > 1 {
                redacted.push_str("<path>");
            } else {
                redacted.push('/');
            }
            previous = path.chars().last();
            rest = &rest[end..];
            continue;
        }
        match c {
            '\r' => {}
            '\n' => redacted.push_str("; "),
            _ => redacted.push(c),
        }
        previous = Some(c);
        rest = &rest[c.len_utf8()..];
        if redacted.len() > MAX_MESSAGE_BYTES * 2 {
            break;
        }
    }
    let mut clean = sanitize_detail(redacted.trim());
    truncate(&mut clean, MAX_MESSAGE_BYTES);
    clean
}

fn is_path_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-' | '@' | '+' | '~')
}

fn truncate(text: &mut String, max: usize) {
    const MARK: &str = "…";
    if text.len() > max {
        let mut cut = max - MARK.len();
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
        text.push_str(MARK);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_paths_are_redacted_and_source_paths_kept() {
        let text = "guard compiler for /src/hooks/a.ts failed in /tmp/eachform-guard-x1/guard.js\n\
                    see /home/alice/.cache/x and /opt/eachform/extism-js/extism-js";
        let clean = sanitize_message(text);
        assert_eq!(
            clean,
            "guard compiler for hooks/a.ts failed in <path>; see <path> and <path>"
        );
        assert_eq!(sanitize_message("a/b and x / y"), "a/b and x / y");
    }

    #[test]
    fn control_characters_are_escaped_and_length_bounded() {
        let clean = sanitize_message("\u{1b}[31mred\u{202e}");
        assert!(
            !clean.contains('\u{1b}') && !clean.contains('\u{202e}'),
            "{clean}"
        );
        let long = sanitize_message(&"x".repeat(10_000));
        assert!(long.len() <= MAX_MESSAGE_BYTES, "{}", long.len());
    }

    #[test]
    fn diagnostics_are_capped() {
        let mut list: Vec<Diagnostic> = (0..80).map(|_| Diagnostic::error("x", "y")).collect();
        cap(&mut list);
        assert_eq!(list.len(), MAX_DIAGNOSTICS);
        assert_eq!(
            list.last().map(|d| d.code.as_str()),
            Some("report.truncated")
        );
    }
}
