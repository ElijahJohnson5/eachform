//! The protocol's constrained semver ranges (`semverRange` in `protocol/schemas/common.schema.json`).
//! Shared by the runtime and the control plane (moved from `adaptive-runtime`'s
//! `installations::semver`; management had a copy) so both decide compatibility the same way.
//!
//! Exact (`1.2.3`), caret (`^1.2.3`), tilde (`~1.2.3`) and one bounded interval (`>=1.2.0 <2.0.0`),
//! with npm semantics: a bare version is exact, `^0.2.3` is `>=0.2.3 <0.3.0`, `^0.0.3` is
//! `>=0.0.3 <0.0.4`. Ranges never contain pre-releases, and a pre-release version satisfies no
//! range (npm excludes pre-releases unless a comparator names the same version with a
//! pre-release, which the protocol's ranges cannot).

use std::cmp::Ordering;

/// A parsed `MAJOR.MINOR.PATCH[-PRE]` version (no build metadata).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    core: (u64, u64, u64),
    pre: Option<String>,
}

impl Version {
    /// Parses a protocol `semver` (numeric parts at most 9 digits, no leading zeros).
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        if text.len() > 64 {
            return None;
        }
        let (core, pre) = match text.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (text, None),
        };
        let core = parse_core(core)?;
        if let Some(pre) = pre {
            let valid = pre.split('.').all(|id| {
                !id.is_empty()
                    && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
                    && (!id.chars().all(|c| c.is_ascii_digit()) || numeric(id).is_some())
            });
            if !valid {
                return None;
            }
        }
        Some(Self {
            core,
            pre: pre.map(str::to_owned),
        })
    }
}

/// Parses `MAJOR.MINOR.PATCH`.
fn parse_core(text: &str) -> Option<(u64, u64, u64)> {
    let mut parts = text.split('.');
    let core = (
        numeric(parts.next()?)?,
        numeric(parts.next()?)?,
        numeric(parts.next()?)?,
    );
    parts.next().is_none().then_some(core)
}

/// `0` or `[1-9][0-9]{0,8}`.
fn numeric(text: &str) -> Option<u64> {
    let ok = !text.is_empty()
        && text.len() <= 9
        && text.chars().all(|c| c.is_ascii_digit())
        && (text == "0" || !text.starts_with('0'));
    ok.then(|| text.parse().ok()).flatten()
}

/// A parsed range: `lower <= v < upper` (upper `None` = exactly `lower`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Range {
    lower: (u64, u64, u64),
    upper: Option<(u64, u64, u64)>,
}

impl Range {
    /// Parses a protocol `semverRange`.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        if let Some(rest) = text.strip_prefix(">=") {
            let (lower, upper) = rest.split_once(" <")?;
            return Some(Self {
                lower: parse_core(lower)?,
                upper: Some(parse_core(upper)?),
            });
        }
        if let Some(rest) = text.strip_prefix('^') {
            let lower = parse_core(rest)?;
            let upper = match lower {
                (0, 0, patch) => (0, 0, patch.checked_add(1)?),
                (0, minor, _) => (0, minor.checked_add(1)?, 0),
                (major, _, _) => (major.checked_add(1)?, 0, 0),
            };
            return Some(Self {
                lower,
                upper: Some(upper),
            });
        }
        if let Some(rest) = text.strip_prefix('~') {
            let lower = parse_core(rest)?;
            return Some(Self {
                lower,
                upper: Some((lower.0, lower.1.checked_add(1)?, 0)),
            });
        }
        Some(Self {
            lower: parse_core(text)?,
            upper: None,
        })
    }

    /// Whether `version` satisfies the range. Pre-releases never do.
    #[must_use]
    pub fn matches(&self, version: &Version) -> bool {
        if version.pre.is_some() {
            return false;
        }
        match self.upper {
            None => version.core == self.lower,
            Some(upper) => {
                version.core.cmp(&self.lower) != Ordering::Less
                    && version.core.cmp(&upper) == Ordering::Less
            }
        }
    }
}

/// Whether `version` satisfies `range`; `false` if either does not parse.
#[must_use]
pub fn satisfies(range: &str, version: &str) -> bool {
    match (Range::parse(range), Version::parse(version)) {
        (Some(range), Some(version)) => range.matches(&version),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn range_forms() {
        let cases = [
            ("1.2.3", "1.2.3", true),
            ("1.2.3", "1.2.4", false),
            ("^1.2.3", "1.9.0", true),
            ("^1.2.3", "2.0.0", false),
            ("^1.2.3", "1.2.2", false),
            ("^0.2.3", "0.2.9", true),
            ("^0.2.3", "0.3.0", false),
            ("^0.0.3", "0.0.3", true),
            ("^0.0.3", "0.0.4", false),
            ("~1.2.3", "1.2.9", true),
            ("~1.2.3", "1.3.0", false),
            (">=1.2.0 <2.0.0", "1.2.0", true),
            (">=1.2.0 <2.0.0", "2.0.0", false),
            ("^1.0.0", "1.1.0-beta", false),
            ("1.0.0", "1.0.0-rc.1", false),
            ("^1.0.0", "01.0.0", false),
            ("1.x", "1.0.0", false),
            (">=1.0.0", "1.0.0", false),
        ];
        for (range, version, expected) in cases {
            assert_eq!(satisfies(range, version), expected, "{range} vs {version}");
        }
    }

    #[test]
    fn versions_order_and_parse() {
        assert!(satisfies("^1.0.0", "1.4.2"));
        assert!(!satisfies("^01.0.0", "1.0.0"));
    }

    #[test]
    fn versions() {
        assert!(Version::parse("1.0.0-alpha.1").is_some());
        assert!(Version::parse("1.0.0-01").is_none());
        assert!(Version::parse("1.0").is_none());
        assert!(Version::parse("1.0.0+build").is_none());
        assert!(Version::parse("1234567890.0.0").is_none());
    }
}
