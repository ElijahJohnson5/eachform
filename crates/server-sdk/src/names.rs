//! Name patterns the registration checks use (the TS SDK's regular expressions, by hand).

fn is_lower(b: u8) -> bool {
    b.is_ascii_lowercase()
}

/// `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`: access classes, feature ids, menu entry ids.
pub(crate) fn is_kebab(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.first().copied().is_some_and(is_lower)
        && !name.ends_with('-')
        && !name.contains("--")
        && bytes
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// `^[a-z][A-Za-z0-9]*$`: entities, placements, field names, block names.
pub(crate) fn is_lower_camel(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.first().copied().is_some_and(is_lower) && bytes.iter().all(u8::is_ascii_alphanumeric)
}

/// `^[a-z][a-z0-9_.:-]*$` (at most 64): role names.
pub(crate) fn is_role(name: &str) -> bool {
    let bytes = name.as_bytes();
    name.len() <= 64
        && bytes.first().copied().is_some_and(is_lower)
        && bytes.iter().all(|&b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b':' | b'-')
        })
}

/// `^[a-z][a-z0-9_.]{0,63}$`: guard problem codes.
pub(crate) fn is_error_code(code: &str) -> bool {
    let bytes = code.as_bytes();
    code.len() <= 64
        && bytes.first().copied().is_some_and(is_lower)
        && bytes
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.'))
}

/// `^[a-z][a-zA-Z0-9]{0,31}$`: feature collection names.
pub(crate) fn is_collection(name: &str) -> bool {
    name.len() <= 32 && is_lower_camel(name)
}

/// The protocol's `primitiveName`: `^[a-z][a-z0-9]*(\.[a-z][A-Za-z0-9]*){1,7}$`, at most 128.
pub(crate) fn is_primitive_name(name: &str) -> bool {
    let segments: Vec<&str> = name.split('.').collect();
    name.len() <= 128
        && (2..=8).contains(&segments.len())
        && segments.iter().enumerate().all(|(index, segment)| {
            let bytes = segment.as_bytes();
            bytes.first().copied().is_some_and(is_lower)
                && if index == 0 {
                    bytes
                        .iter()
                        .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit())
                } else {
                    bytes.iter().all(u8::is_ascii_alphanumeric)
                }
        })
}

/// `^(/[A-Za-z0-9_]+){1,8}$`: a catalog relationship's JSON Pointer.
pub(crate) fn is_field_pointer(pointer: &str) -> bool {
    let Some(rest) = pointer.strip_prefix('/') else {
        return false;
    };
    let segments: Vec<&str> = rest.split('/').collect();
    segments.len() <= 8
        && segments.iter().all(|segment| {
            !segment.is_empty()
                && segment
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patterns() {
        assert!(
            is_kebab("job-anchored") && !is_kebab("job--x") && !is_kebab("Job") && !is_kebab("a-")
        );
        assert!(is_lower_camel("jobId") && !is_lower_camel("job_id") && !is_lower_camel(""));
        assert!(is_role("field.tech:lead") && !is_role("Admin"));
        assert!(is_error_code("assignment_blocked") && !is_error_code("a-b"));
        assert!(
            is_field_pointer("/items/id")
                && !is_field_pointer("items")
                && !is_field_pointer("/a//b")
        );
    }
}
