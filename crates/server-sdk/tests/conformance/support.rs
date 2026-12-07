//! Fixture access, the manual deadline clock and the placeholder matcher (as `fixtures.ts`,
//! `test-clock.ts` and `placeholders.ts` in `tests/host-conformance`).

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use eachform_server::{BoxFuture, Clock};
use serde_json::{Map, Value};
use tokio::sync::watch;

/// `protocol/fixtures/`.
pub(crate) fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/fixtures")
}

/// `protocol/fixtures/host-sdk/`.
pub(crate) fn suite_dir() -> PathBuf {
    fixtures_dir().join("host-sdk")
}

pub(crate) fn read_bytes(path: &PathBuf) -> Vec<u8> {
    std::fs::read(path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

/// A fixture parsed strictly (no duplicate members; numbers as the protocol reads them).
pub(crate) fn read_json(path: &PathBuf) -> Value {
    eachform_server::protocol::parse_strict(&read_bytes(path))
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

pub(crate) fn str_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key]
        .as_str()
        .unwrap_or_else(|| panic!("{key} is not a string in {value}"))
}

fn real_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}

/// Wire time is real (the scripted runtime checks freshness); deadlines move only when the
/// runner advances them.
#[derive(Debug)]
pub(crate) struct ManualDeadlines {
    now: watch::Sender<u64>,
}

impl ManualDeadlines {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            now: watch::Sender::new(0),
        })
    }

    pub(crate) fn advance(&self, ms: u64) {
        self.now.send_modify(|now| *now += ms);
    }
}

impl Clock for ManualDeadlines {
    fn unix_ms(&self) -> u64 {
        real_unix_ms()
    }

    fn deadline_ms(&self) -> u64 {
        *self.now.borrow()
    }

    fn sleep_until(&self, at: u64) -> BoxFuture<'static, ()> {
        let mut now = self.now.subscribe();
        Box::pin(async move {
            while *now.borrow_and_update() < at {
                if now.changed().await.is_err() {
                    std::future::pending::<()>().await;
                }
            }
        })
    }
}

/// The installation index's wall clock, pinned to the case's `now`.
#[derive(Debug)]
pub(crate) struct FixedWallClock(pub u64);

impl Clock for FixedWallClock {
    fn unix_ms(&self) -> u64 {
        self.0
    }

    fn deadline_ms(&self) -> u64 {
        0
    }

    fn sleep_until(&self, _at: u64) -> BoxFuture<'static, ()> {
        Box::pin(std::future::pending())
    }
}

const PLACEHOLDERS: [&str; 11] = [
    "<traceId>",
    "<traceId2>",
    "<traceId3>",
    "<instant>",
    "<day>",
    "<nonce>",
    "<diagnosticId>",
    "<timestamp>",
    "<signature>",
    "<any>",
    "<epochMs>",
];

/// The smallest number `<epochMs>` accepts (2001-09-09), so a duration or count never passes.
const MIN_EPOCH_MS: u64 = 1_000_000_000_000;

fn is_lower_hex(text: &str, len: usize) -> bool {
    text.len() == len && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// `YYYY-MM-DD`.
fn is_day(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 10
        && bytes.iter().enumerate().all(|(i, b)| match i {
            4 | 7 => *b == b'-',
            _ => b.is_ascii_digit(),
        })
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ`.
fn is_instant(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 24
        && text.get(..10).is_some_and(is_day)
        && bytes.iter().enumerate().skip(10).all(|(i, b)| match i {
            10 => *b == b'T',
            13 | 16 => *b == b':',
            19 => *b == b'.',
            23 => *b == b'Z',
            _ => b.is_ascii_digit(),
        })
}

fn matches_placeholder(placeholder: &str, actual: &Value) -> bool {
    if placeholder == "<epochMs>" {
        return actual
            .as_u64()
            .is_some_and(|ms| (MIN_EPOCH_MS..=9_007_199_254_740_991).contains(&ms));
    }
    let Some(text) = actual.as_str() else {
        return placeholder == "<any>";
    };
    match placeholder {
        "<traceId>" | "<traceId2>" | "<traceId3>" | "<nonce>" | "<diagnosticId>" => {
            is_lower_hex(text, 32)
        }
        "<instant>" => is_instant(text),
        "<day>" => is_day(text),
        "<timestamp>" => {
            text == "0"
                || (text.len() <= 16
                    && !text.starts_with('0')
                    && text.bytes().all(|b| b.is_ascii_digit()))
        }
        "<signature>" => text
            .strip_prefix("v1=")
            .is_some_and(|hex| is_lower_hex(hex, 64)),
        _ => true,
    }
}

pub(crate) type Bindings = Map<String, Value>;

fn is_placeholder(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| PLACEHOLDERS.contains(text))
}

/// Where `actual` differs from `expected` (placeholders match patterns; `<traceId>` binds).
/// `None` for `actual` is a missing value.
pub(crate) fn mismatches(
    expected: &Value,
    actual: Option<&Value>,
    bindings: &mut Bindings,
    path: &str,
) -> Vec<String> {
    if let Some(placeholder) = is_placeholder(expected) {
        let Some(actual) = actual else {
            return vec![format!("{path}: missing (expected {placeholder})")];
        };
        if !matches_placeholder(placeholder, actual) {
            return vec![format!("{path}: {actual} is not a {placeholder}")];
        }
        if placeholder.starts_with("<traceId") {
            if let Some(seen) = bindings.get(placeholder)
                && seen != actual
            {
                return vec![format!(
                    "{path}: {actual} is not the {placeholder} seen before"
                )];
            }
            bindings.insert(placeholder.to_owned(), actual.clone());
        }
        return Vec::new();
    }
    match expected {
        Value::Array(items) => {
            let Some(Value::Array(actual)) = actual else {
                return vec![format!("{path}: expected an array, got {actual:?}")];
            };
            if actual.len() != items.len() {
                return vec![format!(
                    "{path}: expected {} items, got {}",
                    items.len(),
                    actual.len()
                )];
            }
            items
                .iter()
                .enumerate()
                .flat_map(|(i, item)| {
                    mismatches(item, actual.get(i), bindings, &format!("{path}/{i}"))
                })
                .collect()
        }
        Value::Object(members) => {
            let Some(Value::Object(actual)) = actual else {
                return vec![format!("{path}: expected an object, got {actual:?}")];
            };
            let mut keys: Vec<&String> = members.keys().chain(actual.keys()).collect();
            keys.sort();
            keys.dedup();
            keys.into_iter()
                .flat_map(|key| {
                    let at = format!("{path}/{key}");
                    match members.get(key) {
                        None => vec![format!("{at}: unexpected member")],
                        Some(item) => mismatches(item, actual.get(key), bindings, &at),
                    }
                })
                .collect()
        }
        _ => match actual {
            Some(actual) if same_scalar(expected, actual) => Vec::new(),
            _ => vec![format!("{path}: expected {expected}, got {actual:?}")],
        },
    }
}

/// Scalars compare as JSON values do in JS: numbers by value.
fn same_scalar(expected: &Value, actual: &Value) -> bool {
    match (expected, actual) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        _ => expected == actual,
    }
}

/// `value` with each placeholder that `values` binds replaced.
pub(crate) fn substitute(value: &Value, values: &Bindings) -> Value {
    if let Some(placeholder) = is_placeholder(value) {
        return values
            .get(placeholder)
            .cloned()
            .unwrap_or_else(|| value.clone());
    }
    match value {
        Value::Array(items) => {
            Value::Array(items.iter().map(|item| substitute(item, values)).collect())
        }
        Value::Object(members) => Value::Object(
            members
                .iter()
                .map(|(key, item)| (key.clone(), substitute(item, values)))
                .collect(),
        ),
        _ => value.clone(),
    }
}
