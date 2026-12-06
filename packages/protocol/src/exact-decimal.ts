/**
 * Exact decimal arithmetic for UI tree computations (ADR-0037). A number is taken in its
 * shortest round-trip decimal form (what `String(n)` and RFC 8785 write), held as a big-integer
 * mantissa and a decimal scale, and only the final result becomes a double again. So `0.1 × 3`
 * is exactly `0.3`, and rounding sees the exact product, never a binary approximation of it.
 */

/** `mantissa × 10^-scale`, with `scale >= 0`. */
export interface Decimal {
  readonly mantissa: bigint;
  readonly scale: number;
}

const NUMBER = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/u;

/** The largest magnitude a computation accepts or returns: `Number.MAX_SAFE_INTEGER`. */
const LIMIT = BigInt(Number.MAX_SAFE_INTEGER);

/** The exact decimal a finite number's shortest round-trip text denotes; `null` otherwise. */
export function toDecimal(value: number): Decimal | null {
  if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) return null;
  const match = NUMBER.exec(String(value));
  if (match === null) return null;
  const [, sign = '', whole = '0', fraction = '', exponent = '0'] = match;
  let mantissa = BigInt(`${whole}${fraction}`);
  let scale = fraction.length - Number(exponent);
  if (scale < 0) {
    mantissa *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { mantissa: sign === '-' ? -mantissa : mantissa, scale };
}

function aligned(a: Decimal, b: Decimal): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale);
  return [
    a.mantissa * 10n ** BigInt(scale - a.scale),
    b.mantissa * 10n ** BigInt(scale - b.scale),
    scale,
  ];
}

export function add(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = aligned(a, b);
  return { mantissa: x + y, scale };
}

export function subtract(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = aligned(a, b);
  return { mantissa: x - y, scale };
}

export function multiply(a: Decimal, b: Decimal): Decimal {
  return { mantissa: a.mantissa * b.mantissa, scale: a.scale + b.scale };
}

/** To the nearest integer, halves away from zero (2.5 → 3, −2.5 → −3). */
export function roundHalfAwayFromZero(a: Decimal): Decimal {
  if (a.scale === 0) return a;
  const unit = 10n ** BigInt(a.scale);
  const negative = a.mantissa < 0n;
  const magnitude = negative ? -a.mantissa : a.mantissa;
  let whole = magnitude / unit;
  if ((magnitude % unit) * 2n >= unit) whole += 1n;
  return { mantissa: negative ? -whole : whole, scale: 0 };
}

/**
 * The double nearest to `a`, or `null` when its magnitude exceeds 2^53 − 1 (a result the
 * protocol does not represent: it displays as nothing).
 */
export function toNumber(a: Decimal): number | null {
  const unit = 10n ** BigInt(a.scale);
  const magnitude = a.mantissa < 0n ? -a.mantissa : a.mantissa;
  // Anything whose integer part exceeds the limit (or equals it with a fraction) is out.
  if (magnitude > LIMIT * unit) return null;
  if (a.scale === 0) return Number(a.mantissa);
  const digits = magnitude.toString().padStart(a.scale + 1, '0');
  const text = `${a.mantissa < 0n ? '-' : ''}${digits.slice(0, -a.scale)}.${digits.slice(-a.scale)}`;
  const value = Number(text);
  return Object.is(value, -0) ? 0 : value;
}
