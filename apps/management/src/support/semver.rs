//! The protocol's constrained semver ranges (`semverRange` in `protocol/schemas/common.schema.json`),
//! with the same npm semantics as the runtime's `installations::semver`: exact (`1.2.3`), caret,
//! tilde and one bounded interval (`>=1.2.0 <2.0.0`); pre-releases satisfy no range.

type Core = (u64, u64, u64);

/// Whether `version` satisfies `range`; `false` if either does not parse.
pub fn satisfies(range: &str, version: &str) -> bool {
    match (parse_range(range), parse_version(version)) {
        (Some((lower, None)), Some(version)) => version == lower,
        (Some((lower, Some(upper))), Some(version)) => version >= lower && version < upper,
        _ => false,
    }
}

/// A release version's core; pre-releases (`-x`) return `None`.
fn parse_version(text: &str) -> Option<Core> {
    if text.len() > 64 || text.contains('-') {
        return None;
    }
    parse_core(text)
}

fn parse_range(text: &str) -> Option<(Core, Option<Core>)> {
    if let Some(rest) = text.strip_prefix(">=") {
        let (lower, upper) = rest.split_once(" <")?;
        return Some((parse_core(lower)?, Some(parse_core(upper)?)));
    }
    if let Some(rest) = text.strip_prefix('^') {
        let lower = parse_core(rest)?;
        let upper = match lower {
            (0, 0, patch) => (0, 0, patch.checked_add(1)?),
            (0, minor, _) => (0, minor.checked_add(1)?, 0),
            (major, _, _) => (major.checked_add(1)?, 0, 0),
        };
        return Some((lower, Some(upper)));
    }
    if let Some(rest) = text.strip_prefix('~') {
        let lower = parse_core(rest)?;
        return Some((lower, Some((lower.0, lower.1.checked_add(1)?, 0))));
    }
    Some((parse_core(text)?, None))
}

fn parse_core(text: &str) -> Option<Core> {
    let mut parts = text.split('.');
    let core = (
        numeric(parts.next()?)?,
        numeric(parts.next()?)?,
        numeric(parts.next()?)?,
    );
    parts.next().is_none().then_some(core)
}

fn numeric(text: &str) -> Option<u64> {
    let ok = !text.is_empty()
        && text.len() <= 9
        && text.bytes().all(|b| b.is_ascii_digit())
        && (text == "0" || !text.starts_with('0'));
    ok.then(|| text.parse().ok()).flatten()
}

#[cfg(test)]
mod tests {
    use super::satisfies;

    #[test]
    fn range_forms() {
        assert!(satisfies("^1.0.0", "1.4.2"));
        assert!(!satisfies("^1.0.0", "2.0.0"));
        assert!(satisfies("~1.2.0", "1.2.9"));
        assert!(!satisfies("~1.2.0", "1.3.0"));
        assert!(satisfies("^0.2.3", "0.2.9"));
        assert!(!satisfies("^0.2.3", "0.3.0"));
        assert!(satisfies(">=1.2.0 <2.0.0", "1.9.0"));
        assert!(satisfies("1.2.3", "1.2.3"));
        assert!(!satisfies("1.2.3", "1.2.4"));
        assert!(!satisfies("^1.0.0", "1.1.0-beta"));
        assert!(!satisfies("^01.0.0", "1.0.0"));
    }
}
