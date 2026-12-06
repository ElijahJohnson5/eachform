//! Calendar dates and UTC instants (ADR-0035), shared by the value checks and the evaluator.
//! Mirrors `packages/protocol/src/field-values-dates.ts`. Digits are ASCII only (`[0-9]`, as
//! ECMAScript's `\d`; never Unicode digits).

use crate::utc::days_from_civil;
pub use crate::utc::is_calendar_date;

/// ASCII digits as a number; `None` if any byte is not one.
fn number(text: &[u8]) -> Option<i64> {
    text.iter().try_fold(0_i64, |value, &digit| {
        digit
            .is_ascii_digit()
            .then(|| value * 10 + i64::from(digit - b'0'))
    })
}

/// The year, month and day of a calendar date (`None` unless [`is_calendar_date`]).
pub(crate) fn calendar_date(text: &str) -> Option<(i64, i64, i64)> {
    if !is_calendar_date(text) {
        return None;
    }
    let b = text.as_bytes();
    Some((number(&b[0..4])?, number(&b[5..7])?, number(&b[8..10])?))
}

/// Whether `text` is a UTC instant `YYYY-MM-DDTHH:MM:SS.sssZ` exactly (what
/// `Date.prototype.toISOString` writes), on a real day, without leap seconds.
#[must_use]
pub fn is_utc_instant(text: &str) -> bool {
    let b = text.as_bytes();
    if b.len() != 24
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
        || b[19] != b'.'
        || b[23] != b'Z'
        || number(&b[20..23]).is_none()
    {
        return false;
    }
    let Some(date) = text.get(..10) else {
        return false;
    };
    let (Some(hour), Some(minute), Some(second)) =
        (number(&b[11..13]), number(&b[14..16]), number(&b[17..19]))
    else {
        return false;
    };
    is_calendar_date(date) && hour <= 23 && minute <= 59 && second <= 59
}

/// Milliseconds since the Unix epoch of an instant (`None` unless [`is_utc_instant`]).
pub(crate) fn instant_epoch_ms(text: &str) -> Option<i64> {
    if !is_utc_instant(text) {
        return None;
    }
    let b = text.as_bytes();
    let (year, month, day) = calendar_date(text.get(..10)?)?;
    let seconds = number(&b[11..13])? * 3600 + number(&b[14..16])? * 60 + number(&b[17..19])?;
    Some((days_from_civil(year, month, day) * 86_400 + seconds) * 1000 + number(&b[20..23])?)
}

/// Days since 1970-01-01 of a calendar date (`None` unless [`is_calendar_date`]).
pub(crate) fn day_number(text: &str) -> Option<i64> {
    let (year, month, day) = calendar_date(text)?;
    Some(days_from_civil(year, month, day))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn reads_instants_to_the_millisecond() {
        assert_eq!(instant_epoch_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(instant_epoch_ms("1969-12-31T23:59:59.999Z"), Some(-1));
        assert_eq!(
            instant_epoch_ms("2026-12-05T12:00:00.000Z"),
            Some(1_796_472_000_000)
        );
        assert_eq!(instant_epoch_ms("2026-12-05T12:00:00Z"), None);
    }

    #[test]
    fn digits_are_ascii_only() {
        assert!(!is_utc_instant("2026-12-05T1٢:00:00.000Z"));
        assert!(!is_utc_instant("2026-12-05T1a:00:00.000Z"));
        assert!(!is_calendar_date("٢٠٢٦-12-05"));
        assert_eq!(day_number("1970-01-02"), Some(1));
    }
}
