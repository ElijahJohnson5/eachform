//! Exact decimal arithmetic for UI tree computations (ADR-0037), as
//! `packages/protocol/src/exact-decimal.ts` does it. A number is taken in its shortest round-trip
//! decimal form (what `String(n)` and RFC 8785 write), held as an exact magnitude and a decimal
//! scale, and only the final result becomes a double again. So `0.1 × 3` is exactly `0.3`, and
//! rounding sees the exact product, never a binary approximation of it.
//!
//! TS holds the magnitude in a `BigInt`; here it is a vector of decimal digits, which is all the
//! arithmetic needs (aligning scales appends zeros, rounding splits the digits). Operands have at
//! most 17 significant digits and a scale of at most 340 or so, so the numbers stay small.

use std::cmp::Ordering;

/// The largest magnitude a computation accepts or returns: `Number.MAX_SAFE_INTEGER`.
const LIMIT: f64 = 9_007_199_254_740_991.0;
/// [`LIMIT`] as decimal digits, most significant first.
const LIMIT_DIGITS: &[u8] = b"9007199254740991";

/// `±magnitude × 10^-scale`. `digits` holds the magnitude's decimal digits, least significant
/// first, without leading zeros (zero is empty and never negative).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Decimal {
    negative: bool,
    digits: Vec<u8>,
    scale: usize,
}

impl Decimal {
    fn new(negative: bool, mut digits: Vec<u8>, scale: usize) -> Self {
        while digits.last() == Some(&0) {
            digits.pop();
        }
        let negative = negative && !digits.is_empty();
        Self {
            negative,
            digits,
            scale,
        }
    }

    /// The exact decimal a finite number's shortest round-trip text denotes; `None` for a
    /// non-finite number or one whose magnitude exceeds 2^53 − 1.
    pub(crate) fn from_f64(value: f64) -> Option<Self> {
        if !value.is_finite() || value.abs() > LIMIT {
            return None;
        }
        // `{:e}` writes the shortest round-trip digits, as ECMAScript's Number::toString picks
        // them, in scientific form: `1.21e0`, `3e-12`, `-0e0`.
        let text = format!("{value:e}");
        let (mantissa, exponent) = text.split_once('e')?;
        let exponent: i64 = exponent.parse().ok()?;
        let (negative, mantissa) = match mantissa.strip_prefix('-') {
            Some(rest) => (true, rest),
            None => (false, mantissa),
        };
        let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
        let mut digits = Vec::with_capacity(whole.len() + fraction.len());
        for byte in whole.bytes().chain(fraction.bytes()).rev() {
            if !byte.is_ascii_digit() {
                return None;
            }
            digits.push(byte - b'0');
        }
        let scale = i64::try_from(fraction.len()).ok()? - exponent;
        if scale < 0 {
            let zeros = usize::try_from(-scale).ok()?;
            digits.splice(0..0, std::iter::repeat_n(0, zeros));
            return Some(Self::new(negative, digits, 0));
        }
        Some(Self::new(negative, digits, usize::try_from(scale).ok()?))
    }

    /// The magnitude's digits at `scale` (which is at least `self.scale`).
    fn aligned(&self, scale: usize) -> Vec<u8> {
        if self.digits.is_empty() {
            return Vec::new();
        }
        let mut digits = vec![0; scale - self.scale];
        digits.extend_from_slice(&self.digits);
        digits
    }

    pub(crate) fn add(&self, other: &Self) -> Self {
        let scale = self.scale.max(other.scale);
        let (a, b) = (self.aligned(scale), other.aligned(scale));
        if self.negative == other.negative {
            return Self::new(self.negative, add_magnitudes(&a, &b), scale);
        }
        match compare_magnitudes(&a, &b) {
            Ordering::Less => Self::new(other.negative, subtract_magnitudes(&b, &a), scale),
            _ => Self::new(self.negative, subtract_magnitudes(&a, &b), scale),
        }
    }

    pub(crate) fn subtract(&self, other: &Self) -> Self {
        let negated = Self::new(!other.negative, other.digits.clone(), other.scale);
        self.add(&negated)
    }

    pub(crate) fn multiply(&self, other: &Self) -> Self {
        let mut product = vec![0_u32; self.digits.len() + other.digits.len()];
        for (i, &x) in self.digits.iter().enumerate() {
            let mut carry = 0_u32;
            for (j, &y) in other.digits.iter().enumerate() {
                let cell = product[i + j] + u32::from(x) * u32::from(y) + carry;
                product[i + j] = cell % 10;
                carry = cell / 10;
            }
            let mut k = i + other.digits.len();
            while carry > 0 {
                let cell = product[k] + carry;
                product[k] = cell % 10;
                carry = cell / 10;
                k += 1;
            }
        }
        // Every cell is a single digit after the carries.
        let digits = product
            .into_iter()
            .map(|digit| u8::try_from(digit).unwrap_or(0))
            .collect();
        Self::new(
            self.negative != other.negative,
            digits,
            self.scale + other.scale,
        )
    }

    /// To the nearest integer, halves away from zero (2.5 → 3, −2.5 → −3).
    pub(crate) fn round_half_away_from_zero(&self) -> Self {
        if self.scale == 0 {
            return self.clone();
        }
        // The remainder is at least half a unit exactly when its first digit is 5 or more.
        let first_fraction = self.digits.get(self.scale - 1).copied().unwrap_or(0);
        let mut whole = self.digits.get(self.scale..).unwrap_or(&[]).to_vec();
        if first_fraction >= 5 {
            whole = add_magnitudes(&whole, &[1]);
        }
        Self::new(self.negative, whole, 0)
    }

    /// The double nearest to the value, or `None` when its magnitude exceeds 2^53 − 1 (a result
    /// the protocol does not represent: it displays as nothing). Never negative zero.
    pub(crate) fn to_f64(&self) -> Option<f64> {
        let whole = self.digits.get(self.scale..).unwrap_or(&[]);
        let limit: Vec<u8> = LIMIT_DIGITS
            .iter()
            .rev()
            .map(|digit| digit - b'0')
            .collect();
        let fraction_is_zero = self.digits.iter().take(self.scale).all(|&digit| digit == 0);
        match compare_magnitudes(whole, &limit) {
            Ordering::Greater => return None,
            Ordering::Equal if !fraction_is_zero => return None,
            _ => {}
        }
        let mut text = String::with_capacity(self.digits.len() + self.scale + 3);
        if self.negative {
            text.push('-');
        }
        if whole.is_empty() {
            text.push('0');
        }
        text.extend(whole.iter().rev().map(|&digit| char::from(b'0' + digit)));
        if self.scale > 0 {
            text.push('.');
            for position in (0..self.scale).rev() {
                let digit = self.digits.get(position).copied().unwrap_or(0);
                text.push(char::from(b'0' + digit));
            }
        }
        // Rust's float parsing is correctly rounded for any number of digits, as `Number()` is.
        let value: f64 = text.parse().ok()?;
        Some(if value == 0.0 { 0.0 } else { value })
    }
}

/// Compares magnitudes without leading zeros (least significant digit first).
fn compare_magnitudes(a: &[u8], b: &[u8]) -> Ordering {
    a.len()
        .cmp(&b.len())
        .then_with(|| a.iter().rev().cmp(b.iter().rev()))
}

fn add_magnitudes(a: &[u8], b: &[u8]) -> Vec<u8> {
    let mut sum = Vec::with_capacity(a.len().max(b.len()) + 1);
    let mut carry = 0;
    for i in 0..a.len().max(b.len()) {
        let cell = a.get(i).copied().unwrap_or(0) + b.get(i).copied().unwrap_or(0) + carry;
        sum.push(cell % 10);
        carry = cell / 10;
    }
    if carry > 0 {
        sum.push(carry);
    }
    sum
}

/// `a - b` for `a >= b`.
fn subtract_magnitudes(a: &[u8], b: &[u8]) -> Vec<u8> {
    let mut difference = Vec::with_capacity(a.len());
    let mut borrow = 0;
    for (i, &x) in a.iter().enumerate() {
        let y = b.get(i).copied().unwrap_or(0) + borrow;
        if x >= y {
            difference.push(x - y);
            borrow = 0;
        } else {
            difference.push(x + 10 - y);
            borrow = 1;
        }
    }
    difference
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    fn d(value: f64) -> Decimal {
        Decimal::from_f64(value).unwrap()
    }

    #[test]
    fn reads_the_shortest_decimal() {
        assert_eq!(d(1.21), Decimal::new(false, vec![1, 2, 1], 2));
        assert_eq!(d(-3e-12), Decimal::new(true, vec![3], 12));
        assert_eq!(
            d(1e15),
            Decimal::new(false, [vec![0; 15], vec![1]].concat(), 0)
        );
        assert_eq!(d(-0.0), Decimal::new(false, Vec::new(), 0));
        assert_eq!(Decimal::from_f64(9_007_199_254_740_992.0), None);
        assert_eq!(Decimal::from_f64(f64::NAN), None);
    }

    #[test]
    fn computes_exactly() {
        assert_eq!(d(0.1).add(&d(0.2)).to_f64(), Some(0.3));
        assert_eq!(d(0.3).subtract(&d(0.1)).to_f64(), Some(0.2));
        assert_eq!(d(1.0).subtract(&d(2.5)).to_f64(), Some(-1.5));
        assert_eq!(d(0.1).multiply(&d(3.0)).to_f64(), Some(0.3));
        assert_eq!(d(-1.0).multiply(&d(0.0)).to_f64(), Some(0.0));
        assert_eq!(d(1e-300).add(&d(1.0)).to_f64(), Some(1.0));
        assert_eq!(d(99.0).add(&d(1.0)).to_f64(), Some(100.0));
        assert_eq!(d(100.0).subtract(&d(1.0)).to_f64(), Some(99.0));
    }

    #[test]
    fn rounds_halves_away_from_zero() {
        let round = |value: f64| d(value).round_half_away_from_zero().to_f64();
        assert_eq!(round(2.5), Some(3.0));
        assert_eq!(round(-2.5), Some(-3.0));
        assert_eq!(round(-0.4), Some(0.0));
        assert_eq!(round(9.5), Some(10.0));
        assert_eq!(round(0.049), Some(0.0));
        assert_eq!(
            d(1.005)
                .multiply(&d(1000.0))
                .round_half_away_from_zero()
                .to_f64(),
            Some(1005.0)
        );
    }

    #[test]
    fn refuses_results_beyond_the_limit() {
        assert_eq!(d(LIMIT).to_f64(), Some(LIMIT));
        assert_eq!(d(LIMIT).add(&d(1.0)).to_f64(), None);
        assert_eq!(d(LIMIT).add(&d(0.5)).to_f64(), None);
        assert_eq!(d(-LIMIT).subtract(&d(1.0)).to_f64(), None);
        assert_eq!(d(LIMIT).subtract(&d(0.5)).to_f64(), Some(LIMIT - 1.0));
    }
}
