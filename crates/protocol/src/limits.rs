//! Pre-parse size and nesting-depth limits.
//!
//! These run on the raw bytes before any JSON parser sees them, so an oversized or deeply nested
//! payload is rejected without allocating a value tree or recursing. The scanner is a byte-level
//! state machine (strings and escapes only), mirrored exactly in `packages/protocol`.

use crate::error::{ProtocolError, Stage};

/// Byte and depth limits for one wire document.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// Maximum size in bytes, as received.
    pub max_bytes: usize,
    /// Maximum nesting depth of arrays/objects. A top-level object is depth 1.
    pub max_depth: usize,
}

/// Rejects `bytes` if they exceed `limits`.
///
/// Depth counts `[` and `{` outside JSON strings. Malformed input (e.g. unbalanced brackets) is
/// left for the parser to reject; this only guarantees the parser never sees more than
/// `max_depth` levels or `max_bytes` bytes.
///
/// # Errors
///
/// [`Stage::Limits`] if the input is too large or too deep.
pub fn check_limits(bytes: &[u8], limits: Limits) -> Result<(), ProtocolError> {
    if bytes.len() > limits.max_bytes {
        return Err(ProtocolError::new(
            Stage::Limits,
            format!(
                "document is {} bytes, limit is {}",
                bytes.len(),
                limits.max_bytes
            ),
        ));
    }
    let mut depth = 0_usize;
    let mut in_string = false;
    let mut escaped = false;
    for &byte in bytes {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'[' | b'{' => {
                depth += 1;
                if depth > limits.max_depth {
                    return Err(ProtocolError::new(
                        Stage::Limits,
                        format!("nesting depth exceeds {}", limits.max_depth),
                    ));
                }
            }
            b']' | b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITS: Limits = Limits {
        max_bytes: 64,
        max_depth: 3,
    };

    #[test]
    fn accepts_input_at_the_limits() {
        assert!(check_limits(br#"{"a":[{"b":1}]}"#, LIMITS).is_ok());
        assert!(check_limits(&[b' '; 64], LIMITS).is_ok());
    }

    #[test]
    fn rejects_one_byte_over() {
        let err = check_limits(&[b' '; 65], LIMITS).unwrap_err();
        assert_eq!(err.stage(), Stage::Limits);
    }

    #[test]
    fn rejects_one_level_too_deep() {
        let err = check_limits(br#"{"a":[{"b":[]}]}"#, LIMITS).unwrap_err();
        assert_eq!(err.stage(), Stage::Limits);
    }

    #[test]
    fn ignores_brackets_inside_strings_and_escapes() {
        assert!(check_limits(br#"{"a":"[[[[{{{{\"[[[["}"#, LIMITS).is_ok());
    }
}
