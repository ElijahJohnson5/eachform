//! Money limits as `kindValueProblem` writes them (ADR-0035): an integer amount of minor units
//! of an ISO 4217 currency, formatted with integer arithmetic only.
//!
//! The TS SDK formats with `Intl.NumberFormat` in the host process's default locale; this port
//! writes en-US (what the conformance cases fix) from tables, so it depends on no locale data:
//! the digits after the decimal separator are CLDR's (what `Intl` reports), and the symbols
//! are en-US's. Both tables were generated from Node 26.14.0 (ICU 78.3) by formatting every
//! code `AAA`-`ZZZ`; a code in neither table has 2 digits and shows as the code and a no-break
//! space (`CHF 1.00`).

/// Codes whose amounts do not have 2 digits after the decimal separator, by digits, each list
/// run together (a table of separate codes would trip the spelling check).
const FRACTION_DIGITS: [(u32, &str); 3] = [
    (
        0,
        "ADPAFNALLBIFBYRCLPCOPDJFESPGNFHUFIDRIQDIRRISKITLJPYKMFKPWKRWLAKLBPLUFMGAMGFMMKMROPKRPYGRWFSLLSOSSTDSYPTMMTRLUGXUYIVNDVUVXAFXOFXPFYERZMKZWD",
    ),
    (3, "BHDJODKWDLYDOMRTND"),
    (4, "CLFUYW"),
];

/// Codes en-US writes with a symbol rather than the code (the symbol includes any space).
const SYMBOLS: [(&str, &str); 23] = [
    ("AUD", "A$"),
    ("BRL", "R$"),
    ("CAD", "CA$"),
    ("CNY", "CN¥"),
    ("EUR", "€"),
    ("GBP", "£"),
    ("HKD", "HK$"),
    ("ILS", "₪"),
    ("INR", "₹"),
    ("JPY", "¥"),
    ("KRW", "₩"),
    ("MXN", "MX$"),
    ("NZD", "NZ$"),
    ("PHP", "₱"),
    ("TWD", "NT$"),
    ("USD", "$"),
    ("VND", "₫"),
    ("XAF", "FCFA\u{a0}"),
    ("XCD", "EC$"),
    ("XCG", "Cg.\u{a0}"),
    ("XOF", "F\u{202f}CFA\u{a0}"),
    ("XPF", "CFPF\u{a0}"),
    ("XXX", "¤"),
];

/// The code as `Intl` reads it: three ASCII letters in any case, upper-cased; `None` for
/// anything else (where `Intl.NumberFormat` throws).
fn well_formed(currency: &str) -> Option<String> {
    (currency.len() == 3 && currency.bytes().all(|byte| byte.is_ascii_alphabetic()))
        .then(|| currency.to_ascii_uppercase())
}

/// Digits after the decimal separator of `currency` (2 for USD, 0 for JPY; 2 if unknown).
#[must_use]
pub fn currency_digits(currency: &str) -> u32 {
    well_formed(currency)
        .and_then(|code| {
            FRACTION_DIGITS
                .iter()
                .find(|(_, codes)| {
                    codes
                        .as_bytes()
                        .chunks(3)
                        .any(|known| known == code.as_bytes())
                })
                .map(|(digits, _)| *digits)
        })
        .unwrap_or(2)
}

/// `minor` as an exact decimal string in major units (`125050`, 2 digits → `1250.50`).
#[must_use]
pub fn minor_to_decimal(minor: i64, digits: u32) -> String {
    let sign = if minor < 0 { "-" } else { "" };
    let units = minor.unsigned_abs().to_string();
    let digits = usize::try_from(digits).unwrap_or(usize::MAX);
    if digits == 0 {
        return format!("{sign}{units}");
    }
    let padded = format!("{units:0>width$}", width = digits.saturating_add(1));
    let (whole, fraction) = padded.split_at(padded.len() - digits);
    format!("{sign}{whole}.{fraction}")
}

/// Digits grouped by thousands with commas (`1234567` → `1,234,567`).
fn grouped(whole: &str) -> String {
    let mut out = String::with_capacity(whole.len() + whole.len() / 3);
    for (index, digit) in whole.chars().enumerate() {
        if index > 0 && (whole.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

/// An integer amount of minor units as en-US money text (`-$1,250.50`, `¥100`, `CHF 1.00`),
/// exactly as `Intl.NumberFormat('en-US', {style: 'currency', currency})` writes it. A code that
/// is not three letters gives `<amount> <code>` (`1.00 US`), the TS fallback.
#[must_use]
pub fn format_money(minor: i64, currency: &str) -> String {
    let decimal = minor_to_decimal(minor, currency_digits(currency));
    let Some(code) = well_formed(currency) else {
        return format!("{decimal} {currency}");
    };
    let symbol = SYMBOLS
        .iter()
        .find(|(known, _)| *known == code)
        .map_or_else(
            || format!("{code}\u{a0}"),
            |(_, symbol)| (*symbol).to_owned(),
        );
    let (sign, unsigned) = match decimal.strip_prefix('-') {
        Some(rest) => ("-", rest),
        None => ("", decimal.as_str()),
    };
    let (whole, fraction) = match unsigned.split_once('.') {
        Some((whole, fraction)) => (whole, format!(".{fraction}")),
        None => (unsigned, String::new()),
    };
    format!("{sign}{symbol}{}{fraction}", grouped(whole))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_minor_units_as_decimals() {
        assert_eq!(minor_to_decimal(125_050, 2), "1250.50");
        assert_eq!(minor_to_decimal(-5, 2), "-0.05");
        assert_eq!(minor_to_decimal(99, 0), "99");
        assert_eq!(minor_to_decimal(i64::MIN, 4), "-922337203685477.5808");
    }

    #[test]
    fn formats_as_en_us() {
        assert_eq!(format_money(100, "USD"), "$1.00");
        assert_eq!(format_money(1_000_000, "USD"), "$10,000.00");
        assert_eq!(format_money(100, "JPY"), "¥100");
        assert_eq!(format_money(-123_456_750, "CHF"), "-CHF\u{a0}1,234,567.50");
        assert_eq!(format_money(-1_234_567, "KWD"), "-KWD\u{a0}1,234.567");
        assert_eq!(format_money(5, "usd"), "$0.05");
        assert_eq!(format_money(7, "XOF"), "F\u{202f}CFA\u{a0}7");
        assert_eq!(format_money(100, "US"), "1.00 US");
        assert_eq!(currency_digits("clf"), 4);
        assert_eq!(currency_digits("BHD"), 3);
        assert_eq!(currency_digits("ZWD"), 0);
        assert_eq!(currency_digits("CHF"), 2);
        assert_eq!(currency_digits("U$D"), 2);
    }
}
