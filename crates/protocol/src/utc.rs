//! UTC instants at second precision (`2026-12-03T10:00:00Z`), the time format of the Phase 3
//! documents (`common.schema.json#/$defs/utcSeconds`). Mirrored in
//! `packages/protocol/src/utc.ts`.
//!
//! The schema pattern checks the shape; [`parse_utc_seconds`] also rejects dates that do not
//! exist (`2026-02-30`), so both languages agree on every accepted instant. Leap seconds
//! (`:60`) are not representable, as in ECMAScript.

/// Seconds since the Unix epoch, as signed so instants before 1970 stay representable.
pub type UnixSeconds = i64;

fn is_leap(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if is_leap(year) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Days from 1970-01-01 to the given civil date (proleptic Gregorian; H. Hinnant's algorithm).
pub(crate) fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// The civil date (year, month, day) `days` after 1970-01-01 (proleptic Gregorian).
pub(crate) fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

fn number(text: &[u8]) -> Option<i64> {
    let mut value = 0_i64;
    for &digit in text {
        if !digit.is_ascii_digit() {
            return None;
        }
        value = value * 10 + i64::from(digit - b'0');
    }
    Some(value)
}

/// Parses `YYYY-MM-DDTHH:MM:SSZ` into Unix seconds. `None` unless the text has exactly that
/// shape and names a real date and time (hours 00–23, minutes and seconds 00–59).
#[must_use]
pub fn parse_utc_seconds(text: &str) -> Option<UnixSeconds> {
    let b = text.as_bytes();
    if b.len() != 20
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
        || b[19] != b'Z'
    {
        return None;
    }
    let (year, month, day) = (number(&b[0..4])?, number(&b[5..7])?, number(&b[8..10])?);
    let (hour, minute, second) = (
        number(&b[11..13])?,
        number(&b[14..16])?,
        number(&b[17..19])?,
    );
    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second)
}

/// Whether `text` is a calendar date `YYYY-MM-DD` (years 0001-9999, real days only), as
/// `isCalendarDate` in `packages/protocol/src/field-values-dates.ts` decides (ADR-0035).
#[must_use]
pub fn is_calendar_date(text: &str) -> bool {
    let b = text.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    let (Some(year), Some(month), Some(day)) =
        (number(&b[0..4]), number(&b[5..7]), number(&b[8..10]))
    else {
        return false;
    };
    year >= 1 && (1..=12).contains(&month) && day >= 1 && day <= days_in_month(year, month)
}

/// Formats Unix seconds as `YYYY-MM-DDTHH:MM:SSZ`. `None` outside years 0000–9999.
#[must_use]
pub fn format_utc_seconds(seconds: UnixSeconds) -> Option<String> {
    let (days, rem) = (seconds.div_euclid(86_400), seconds.rem_euclid(86_400));
    let (year, month, day) = civil_from_days(days);
    if !(0..=9999).contains(&year) {
        return None;
    }
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    ))
}

/// The current time in Unix seconds (0 if the clock is before 1970).
#[must_use]
pub fn now_unix_seconds() -> UnixSeconds {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            UnixSeconds::try_from(elapsed.as_secs()).unwrap_or(UnixSeconds::MAX)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_formats_known_instants() {
        let cases = [
            ("1970-01-01T00:00:00Z", 0),
            ("2000-02-29T23:59:59Z", 951_868_799),
            ("2026-12-03T10:00:00Z", 1_796_292_000),
            ("1969-12-31T23:59:59Z", -1),
            ("0000-01-01T00:00:00Z", -62_167_219_200),
            ("0099-12-31T23:59:59Z", -59_011_459_201),
            ("9999-12-31T23:59:59Z", 253_402_300_799),
        ];
        for (text, seconds) in cases {
            assert_eq!(parse_utc_seconds(text), Some(seconds), "{text}");
            assert_eq!(format_utc_seconds(seconds).as_deref(), Some(text));
        }
    }

    #[test]
    fn rejects_impossible_dates_and_other_shapes() {
        for bad in [
            "2026-02-29T00:00:00Z",
            "1900-02-29T00:00:00Z",
            "2026-04-31T00:00:00Z",
            "2026-13-01T00:00:00Z",
            "2026-00-01T00:00:00Z",
            "2026-12-00T00:00:00Z",
            "2026-12-03T24:00:00Z",
            "2026-12-03T10:60:00Z",
            "2026-12-03T10:00:60Z",
            "2026-12-03T10:00:00.000Z",
            "2026-12-03T10:00:00+00:00",
            "2026-12-03 10:00:00Z",
            "+026-12-03T10:00:00Z",
        ] {
            assert_eq!(parse_utc_seconds(bad), None, "{bad}");
        }
        assert!(parse_utc_seconds("2400-02-29T00:00:00Z").is_some());
    }

    #[test]
    fn calendar_dates_are_real_days() {
        for good in ["2026-12-05", "2028-02-29", "0001-01-01", "9999-12-31"] {
            assert!(is_calendar_date(good), "{good}");
        }
        for bad in [
            "2026-02-30",
            "0000-01-01",
            "2026-13-01",
            "2026-12-5",
            "2026/12/05",
        ] {
            assert!(!is_calendar_date(bad), "{bad}");
        }
    }
}
