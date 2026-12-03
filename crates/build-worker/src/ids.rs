//! Build run ids for local builds: UUIDv7 strings, like the control plane's (leased builds get
//! theirs from the lease).

use std::io::Read as _;
use std::time::{SystemTime, UNIX_EPOCH};

/// A new UUIDv7 (RFC 9562): 48-bit Unix millisecond timestamp, version 7, variant `10`, 74
/// random bits; lower-case hyphenated.
///
/// # Errors
///
/// The OS random source cannot be read.
pub fn uuid_v7() -> std::io::Result<String> {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default();
    let mut bytes = [0u8; 16];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes[6..])?;
    for (i, byte) in bytes[..6].iter_mut().enumerate() {
        *byte = u8::try_from((millis >> (8 * (5 - i))) & 0xff).unwrap_or_default();
    }
    bytes[6] = 0x70 | (bytes[6] & 0x0f);
    bytes[8] = 0x80 | (bytes[8] & 0x3f);
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

/// Whether `text` is a lower-case hyphenated UUIDv7.
#[must_use]
pub fn is_uuid_v7(text: &str) -> bool {
    let groups: Vec<&str> = text.split('-').collect();
    groups.iter().map(|g| g.len()).eq([8, 4, 4, 4, 12])
        && groups
            .iter()
            .all(|g| g.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        && groups[2].starts_with('7')
        && groups[3].starts_with(['8', '9', 'a', 'b'])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_well_formed_unique_and_ordered() {
        let a = uuid_v7().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        let b = uuid_v7().unwrap();
        assert!(is_uuid_v7(&a) && is_uuid_v7(&b), "{a} {b}");
        assert!(a < b);
        assert!(!is_uuid_v7("01M8Y9PA2BJW92FMT1JC2VNG5N"));
        assert!(!is_uuid_v7("0190f5a2-1c2b-4c3d-8e4f-0123456789ab"));
    }
}
