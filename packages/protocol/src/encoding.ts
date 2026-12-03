// Strict base64 (RFC 4648 section 4, padded) and base64url (section 5, unpadded) codecs, mirrored
// from crates/protocol/src/encoding.rs. Decoding accepts only the canonical encoding of some byte
// string: the right alphabet, no whitespace, padding exactly where the variant requires it, and
// zero bits after the last byte. Runtime-neutral (no Buffer, no atob).

const STANDARD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const URL_SAFE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function lookup(alphabet: string): Map<number, number> {
  return new Map(
    Array.from({ length: alphabet.length }, (_, index): [number, number] => [
      alphabet.charCodeAt(index),
      index,
    ]),
  );
}

const STANDARD_VALUES = lookup(STANDARD);
const URL_SAFE_VALUES = lookup(URL_SAFE);

function encode(bytes: Uint8Array, alphabet: string, pad: boolean): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const length = Math.min(3, bytes.length - i);
    const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    for (let j = 0; j < 4; j++) {
      if (j <= length) out += alphabet.charAt((n >> (18 - 6 * j)) & 0x3f);
      else if (pad) out += '=';
    }
  }
  return out;
}

function decode(text: string, values: Map<number, number>, pad: boolean): Uint8Array | undefined {
  let body = text;
  if (pad) {
    if (body.length % 4 !== 0) return undefined;
    const padding = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
    body = body.slice(0, body.length - padding);
  }
  if (body.length % 4 === 1) return undefined;
  const out = new Uint8Array(Math.floor((body.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < body.length; i += 4) {
    const chunk = Math.min(4, body.length - i);
    let n = 0;
    for (let j = 0; j < chunk; j++) {
      const value = values.get(body.charCodeAt(i + j));
      if (value === undefined) return undefined;
      n |= value << (18 - 6 * j);
    }
    const length = chunk - 1;
    // The bits after the last byte must be zero (canonical encoding).
    if (length < 3 && (n & ((1 << (8 * (3 - length))) - 1)) !== 0) return undefined;
    for (let j = 0; j < length; j++) out[o++] = (n >> (16 - 8 * j)) & 0xff;
  }
  return out;
}

/** Padded standard base64 (RFC 4648 section 4). */
export function base64Encode(bytes: Uint8Array): string {
  return encode(bytes, STANDARD, true);
}

/** Decodes canonical padded standard base64; `undefined` for anything else. */
export function base64Decode(text: string): Uint8Array | undefined {
  return decode(text, STANDARD_VALUES, true);
}

/** Unpadded base64url (RFC 4648 section 5). */
export function base64urlEncode(bytes: Uint8Array): string {
  return encode(bytes, URL_SAFE, false);
}

/** Decodes canonical unpadded base64url; `undefined` for anything else. */
export function base64urlDecode(text: string): Uint8Array | undefined {
  return decode(text, URL_SAFE_VALUES, false);
}
