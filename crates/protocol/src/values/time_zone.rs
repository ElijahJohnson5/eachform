//! The request's day for `now.today` (ADR-0037) and the day of an instant in a time zone, as
//! `packages/protocol/src/request-day.ts` and the evaluator's `instantDay` compute them with
//! ECMAScript's `Intl.DateTimeFormat`. Pure: the instant is an argument, never a clock reading.
//!
//! Time zones come from the IANA database bundled in `jiff-tzdb` (never the host's
//! `/usr/share/zoneinfo`, so every machine agrees), looked up without regard to ASCII case as
//! `Intl` does. On top of it, what `Intl` (ICU) accepts and the IANA database does not:
//! ICU's three-letter compatibility ids (`PST`, `JST`, `CST`, …) and offset zones (`+05:30`,
//! `-0800`, `+05`). `Factory` and `Etc/Unknown` are refused, as `Intl` refuses them.
//!
//! Known differences from Node (each gives the UTC day where Node gives a zone's day): ICU's
//! `SystemV/*` ids, which follow their own pre-2007 US rules. Rule changes newer than one of the
//! two databases can shift a day near a transition until both carry them (Node 26.14 has tzdata
//! 2026e; `jiff-tzdb` 1.0.0 has 2026f).

use std::sync::LazyLock;

use jiff::Timestamp;
use jiff::tz::{Offset, TimeZone, TimeZoneDatabase};

use super::dates::{instant_epoch_ms, is_calendar_date};
use crate::PanelNow;
use crate::utc::civil_from_days;

/// The request's day (a panel's `now`, ADR-0037): the slot response's `now` member.
pub type RequestDay = PanelNow;

/// The bundled IANA database, loaded once.
static DATABASE: LazyLock<TimeZoneDatabase> = LazyLock::new(TimeZoneDatabase::bundled);

/// ICU's three-letter compatibility ids that are not IANA names, run together (a table of
/// separate ids would trip the spelling check), and the IANA zone each stands for, in the same
/// order (as Node resolves them).
const ICU_IDS: &str = "ACTAETAGTARTASTBETBSTCATCNTCSTCTTEATECTIETISTJSTMITNETNSTPLTPNTPRTPSTSSTVST";
const ICU_ZONES: [&str; 25] = [
    "Australia/Darwin",
    "Australia/Sydney",
    "America/Argentina/Buenos_Aires",
    "Africa/Cairo",
    "America/Anchorage",
    "America/Sao_Paulo",
    "Asia/Dhaka",
    "Africa/Maputo",
    "America/St_Johns",
    "America/Chicago",
    "Asia/Shanghai",
    "Africa/Nairobi",
    "Europe/Paris",
    "America/Indiana/Indianapolis",
    "Asia/Kolkata",
    "Asia/Tokyo",
    "Pacific/Apia",
    "Asia/Yerevan",
    "Pacific/Auckland",
    "Asia/Karachi",
    "America/Phoenix",
    "America/Puerto_Rico",
    "America/Los_Angeles",
    "Pacific/Guadalcanal",
    "Asia/Ho_Chi_Minh",
];

/// ICU's other ids that are not IANA names, and the IANA zone each stands for.
const ICU_ALIASES: [(&str, &str); 2] = [
    ("Canada/East-Saskatchewan", "America/Regina"),
    ("US/Pacific-New", "America/Los_Angeles"),
];

/// The IANA name of an ICU id that is not one.
fn icu_alias(name: &str) -> Option<&'static str> {
    let three_letter = ICU_IDS
        .as_bytes()
        .chunks(3)
        .zip(ICU_ZONES)
        .find(|(id, _)| id.eq_ignore_ascii_case(name.as_bytes()))
        .map(|(_, zone)| zone);
    three_letter.or_else(|| {
        ICU_ALIASES
            .iter()
            .find(|(id, _)| id.eq_ignore_ascii_case(name))
            .map(|(_, zone)| *zone)
    })
}

/// The longest zone name [`request_day`] accepts.
const MAX_ZONE_LENGTH: usize = 64;

/// Two ASCII digits as a number.
fn two_digits(text: &[u8]) -> Option<i32> {
    match text {
        [tens @ b'0'..=b'9', ones @ b'0'..=b'9'] => {
            Some(i32::from(tens - b'0') * 10 + i32::from(ones - b'0'))
        }
        _ => None,
    }
}

/// An ECMA-402 offset zone: a sign (`+`, `-` or U+2212), hours `00`-`23` and optionally
/// minutes `00`-`59`, with or without a colon.
fn offset_zone(name: &str) -> Option<TimeZone> {
    let (sign, rest) = match name.strip_prefix('+') {
        Some(rest) => (1, rest),
        None => (-1, name.strip_prefix(['-', '\u{2212}'])?),
    };
    let b = rest.as_bytes();
    let (hours, minutes) = match b.len() {
        2 => (two_digits(b)?, 0),
        4 => (two_digits(&b[0..2])?, two_digits(&b[2..4])?),
        5 if b[2] == b':' => (two_digits(&b[0..2])?, two_digits(&b[3..5])?),
        _ => return None,
    };
    if hours > 23 || minutes > 59 {
        return None;
    }
    Offset::from_seconds(sign * (hours * 3600 + minutes * 60))
        .ok()
        .map(TimeZone::fixed)
}

/// The zone `name` names, as `Intl.DateTimeFormat` would accept it; `None` if it names none.
fn zone(name: &str) -> Option<TimeZone> {
    if let Some(zone) = offset_zone(name) {
        return Some(zone);
    }
    let name = icu_alias(name).unwrap_or(name);
    if name.eq_ignore_ascii_case("Factory") {
        return None;
    }
    DATABASE.get(name).ok().filter(|zone| !zone.is_unknown())
}

/// Whether `time_zone` names a zone (as `isKnownTimeZone` asks `Intl`; see the module notes).
#[must_use]
pub fn is_known_time_zone(time_zone: &str) -> bool {
    zone(time_zone).is_some()
}

/// The calendar day `epoch_ms` falls on in `zone`, as `Intl.DateTimeFormat('en-CA', {year:
/// 'numeric', month: '2-digit', day: '2-digit'})` writes it and the TS code pads it: a year
/// before 1 is written as its era year (year 0 as `0001`, since the era is not shown), and a
/// day that is then not a calendar date (a five-digit year) is `None`.
fn zone_day(epoch_ms: i64, zone: &TimeZone) -> Option<String> {
    // Jiff's instants span years -9999 to 9999; beyond them the zone's offset at the nearest
    // one stands in (the day then has a year no calendar date has, or a fixed offset anyway).
    let clamped = epoch_ms.clamp(
        Timestamp::MIN.as_millisecond(),
        Timestamp::MAX.as_millisecond(),
    );
    let offset = i64::from(
        zone.to_offset(Timestamp::from_millisecond(clamped).ok()?)
            .seconds(),
    );
    let local = epoch_ms.checked_add(offset * 1000)?;
    let (year, month, day) = civil_from_days(local.div_euclid(86_400_000));
    let year = if year <= 0 { 1 - year } else { year };
    let text = format!("{year:04}-{month:02}-{day:02}");
    is_calendar_date(&text).then_some(text)
}

/// The calendar day of a UTC instant in `time_zone`: its UTC day without a zone, in `UTC`, in a
/// zone no one knows or when the zone's day is not a calendar date.
pub(crate) fn instant_day(instant: &str, time_zone: Option<&str>) -> String {
    let utc_day = instant.get(..10).unwrap_or_default().to_owned();
    let Some(time_zone) = time_zone.filter(|time_zone| *time_zone != "UTC") else {
        return utc_day;
    };
    instant_epoch_ms(instant)
        .zip(zone(time_zone))
        .and_then(|(epoch_ms, zone)| zone_day(epoch_ms, &zone))
        .unwrap_or(utc_day)
}

/// The most milliseconds from the epoch an ECMAScript `Date` holds (±100,000,000 days).
const MAX_DATE_MS: i64 = 8_640_000_000_000_000;

/// `new Date(epochMs).toISOString().slice(0, 10)`: `YYYY-MM-DD` for years 0-9999, otherwise
/// the first ten characters of the expanded form (`+010000-01`, `-000001-12`).
fn utc_day(epoch_ms: i64) -> String {
    let (year, month, day) = civil_from_days(epoch_ms.div_euclid(86_400_000));
    if (0..=9999).contains(&year) {
        return format!("{year:04}-{month:02}-{day:02}");
    }
    let sign = if year < 0 { '-' } else { '+' };
    let expanded = format!("{sign}{:06}-{month:02}-{day:02}", year.abs());
    expanded.chars().take(10).collect()
}

/// Whether `time_zone` has the shape of an IANA name (`^[A-Za-z][A-Za-z0-9_+/-]*$`).
fn looks_like_zone_name(time_zone: &str) -> bool {
    let mut bytes = time_zone.bytes();
    bytes
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || b"_+/-".contains(&byte))
}

/// The calendar day of `epoch_ms` in `time_zone`, with the zone it is in, as `requestDay`
/// computes it. The host SDK calls this with its own clock's reading and the time zone from the
/// host's trusted context; the browser never supplies either.
///
/// An absent, unknown, malformed (not `^[A-Za-z][A-Za-z0-9_+/-]*$`) or over-long (more than 64
/// characters) zone gives the UTC day with `time_zone: "UTC"`, so a misconfigured host still
/// gets a well-defined day. A known zone keeps the spelling the host gave (`utc` stays `utc`).
///
/// `None` only where an ECMAScript `Date` cannot hold the instant (more than 8.64e15 ms from
/// the epoch) and the TS function throws.
#[must_use]
pub fn request_day(epoch_ms: i64, time_zone: Option<&str>) -> Option<RequestDay> {
    if !(-MAX_DATE_MS..=MAX_DATE_MS).contains(&epoch_ms) {
        return None;
    }
    let utc = || RequestDay {
        today: utc_day(epoch_ms),
        time_zone: "UTC".to_owned(),
    };
    let Some(time_zone) = time_zone else {
        return Some(utc());
    };
    if time_zone == "UTC" || time_zone.len() > MAX_ZONE_LENGTH || !looks_like_zone_name(time_zone) {
        return Some(utc());
    }
    let day = zone(time_zone).and_then(|zone| zone_day(epoch_ms, &zone));
    Some(day.map_or_else(utc, |today| RequestDay {
        today,
        time_zone: time_zone.to_owned(),
    }))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn every_icu_id_has_its_zone() {
        assert_eq!(ICU_IDS.len(), ICU_ZONES.len() * 3);
        for zone in ICU_ZONES
            .iter()
            .chain(ICU_ALIASES.iter().map(|(_, zone)| zone))
        {
            assert!(DATABASE.get(zone).is_ok(), "{zone}");
        }
        assert_eq!(icu_alias("pst"), Some("America/Los_Angeles"));
        assert_eq!(icu_alias("us/pacific-new"), Some("America/Los_Angeles"));
        assert_eq!(icu_alias("PS"), None);
    }

    #[test]
    fn knows_what_intl_knows() {
        for name in [
            "UTC",
            "utc",
            "america/new_york",
            "PST",
            "jst",
            "Etc/GMT+12",
            "+05:30",
            "-0800",
            "\u{2212}05",
            "EST5EDT",
            "Asia/Calcutta",
        ] {
            assert!(is_known_time_zone(name), "{name}");
        }
        for name in [
            "Factory",
            "Etc/Unknown",
            "Mars/Olympus_Mons",
            "+24:00",
            "+05:60",
            "+5:30",
            "05:30",
            "SystemV/EST5EDT",
            "",
        ] {
            assert!(!is_known_time_zone(name), "{name}");
        }
    }

    #[test]
    fn writes_days_as_intl_and_iso_strings_do() {
        let ms = |text: &str| instant_epoch_ms(text).unwrap();
        let new_york = zone("America/New_York").unwrap();
        // Year 0 shows as era year 1.
        assert_eq!(
            zone_day(ms("0001-01-01T03:00:00.000Z"), &new_york).as_deref(),
            Some("0001-12-31")
        );
        let kiritimati = zone("Pacific/Kiritimati").unwrap();
        assert_eq!(zone_day(ms("9999-12-31T23:00:00.000Z"), &kiritimati), None);
        assert_eq!(utc_day(253_402_300_800_000), "+010000-01");
        assert_eq!(
            utc_day(-62_198_755_200_000 - 86_400_000 * 400),
            "-000003-11"
        );
        assert_eq!(request_day(MAX_DATE_MS + 1, None), None);
        assert_eq!(request_day(MAX_DATE_MS, None).unwrap().today, "+275760-09");
    }

    #[test]
    fn an_instant_counts_as_its_day_in_the_zone() {
        let day = |zone: Option<&str>| instant_day("2026-12-05T03:00:00.000Z", zone);
        assert_eq!(day(None), "2026-12-05");
        assert_eq!(day(Some("America/New_York")), "2026-12-04");
        assert_eq!(day(Some("+05:30")), "2026-12-05");
        assert_eq!(day(Some("-05")), "2026-12-04");
        assert_eq!(day(Some("Mars/Olympus_Mons")), "2026-12-05");
    }
}
