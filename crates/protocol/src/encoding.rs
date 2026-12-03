//! Strict base64 (RFC 4648 §4, padded) and base64url (§5, unpadded) codecs.
//!
//! Decoding accepts only the canonical encoding of some byte string: the right alphabet, no
//! whitespace, padding exactly where the variant requires it, and zero bits after the last
//! byte. So every byte string has exactly one accepted text, and two different texts never
//! decode to the same bytes. Mirrored in `packages/protocol/src/encoding.ts`.

const STANDARD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL_SAFE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn encode(bytes: &[u8], alphabet: &[u8; 64], pad: bool) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            chunk.get(1).copied().unwrap_or(0),
            chunk.get(2).copied().unwrap_or(0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        let chars = chunk.len() + 1;
        for i in 0..4 {
            if i < chars {
                let index = (n >> (18 - 6 * i)) & 0x3f;
                out.push(char::from(alphabet[index as usize]));
            } else if pad {
                out.push('=');
            }
        }
    }
    out
}

fn value_of(byte: u8, alphabet: &[u8; 64]) -> Option<u32> {
    alphabet
        .iter()
        .position(|&c| c == byte)
        .and_then(|index| u32::try_from(index).ok())
}

fn decode(text: &str, alphabet: &[u8; 64], pad: bool) -> Option<Vec<u8>> {
    let mut body = text.as_bytes();
    if pad {
        if !body.len().is_multiple_of(4) {
            return None;
        }
        let padding = body.iter().rev().take_while(|&&c| c == b'=').count();
        if padding > 2 {
            return None;
        }
        body = &body[..body.len() - padding];
    }
    if body.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(body.len() / 4 * 3 + 2);
    for chunk in body.chunks(4) {
        let mut n = 0_u32;
        for (i, &c) in chunk.iter().enumerate() {
            n |= value_of(c, alphabet)? << (18 - 6 * i);
        }
        let bytes = n.to_be_bytes();
        let len = chunk.len() - 1;
        // The bits after the last byte must be zero (canonical encoding).
        if len < 3 && n & ((1 << (8 * (3 - len))) - 1) != 0 {
            return None;
        }
        out.extend_from_slice(&bytes[1..=len]);
    }
    Some(out)
}

/// Padded standard base64 (RFC 4648 §4).
#[must_use]
pub fn base64_encode(bytes: &[u8]) -> String {
    encode(bytes, STANDARD, true)
}

/// Decodes canonical padded standard base64; `None` for anything else.
#[must_use]
pub fn base64_decode(text: &str) -> Option<Vec<u8>> {
    decode(text, STANDARD, true)
}

/// Unpadded base64url (RFC 4648 §5).
#[must_use]
pub fn base64url_encode(bytes: &[u8]) -> String {
    encode(bytes, URL_SAFE, false)
}

/// Decodes canonical unpadded base64url; `None` for anything else.
#[must_use]
pub fn base64url_decode(text: &str) -> Option<Vec<u8>> {
    decode(text, URL_SAFE, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_known_vectors() {
        let vectors = [
            ("", ""),
            ("a", "YQ=="),
            ("ab", "YWI="),
            ("abc", "YWJj"),
            ("abcd", "YWJjZA=="),
            ("abcde", "YWJjZGU="),
            ("abcdef", "YWJjZGVm"),
        ];
        for (plain, encoded) in vectors {
            assert_eq!(base64_encode(plain.as_bytes()), encoded);
            assert_eq!(base64_decode(encoded).unwrap(), plain.as_bytes());
            let url = encoded.trim_end_matches('=');
            assert_eq!(base64url_encode(plain.as_bytes()), url);
            assert_eq!(base64url_decode(url).unwrap(), plain.as_bytes());
        }
        let all: Vec<u8> = (0..=255).collect();
        assert_eq!(base64_decode(&base64_encode(&all)).unwrap(), all);
        assert_eq!(base64url_decode(&base64url_encode(&all)).unwrap(), all);
    }

    #[test]
    fn rejects_non_canonical_text() {
        for bad in [
            "Zh==", "Zm9=", "Zg", "Zg=", "Z===", "Zm9v\n", "Zm 9v", "Zm9v====", "-_8=",
        ] {
            assert_eq!(base64_decode(bad), None, "{bad:?}");
        }
        for bad in ["Zh", "Zm9", "Zg==", "Z", "+/8", "Zm9v=", " Zm9v"] {
            assert_eq!(base64url_decode(bad), None, "{bad:?}");
        }
    }
}
