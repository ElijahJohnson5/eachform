import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

/** A `sha256:<64 lower-case hex>` content digest. */
export type Digest = `sha256:${string}`;

/** Prefix of every digest string. */
export const DIGEST_PREFIX = 'sha256:';

/**
 * RFC 8785 (JCS) canonical JSON text of `value`.
 *
 * JCS is defined in terms of ECMAScript, so this is a thin layer over `JSON.stringify`: numbers
 * use `Number.prototype.toString` (and `-0` prints as `0`), strings use the ES2019 escaping rules,
 * and object members are sorted by UTF-16 code units (the default `Array.prototype.sort` order).
 * Only plain JSON data is accepted: `undefined`, functions, symbols, bigints, non-finite numbers,
 * strings with lone surrogates and non-plain objects throw a `TypeError` instead of being
 * silently dropped or coerced, so the output always matches the Rust implementation.
 */
export function canonicalize(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`cannot canonicalize number ${value}`);
      return JSON.stringify(value);
    case 'string':
      return canonicalString(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((item: unknown) => canonicalize(item)).join(',')}]`;
      }
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError('cannot canonicalize a non-plain object');
      }
      const entries: [string, unknown][] = Object.entries(value);
      // `<` on strings compares UTF-16 code units, which is exactly the RFC 8785 order.
      const members = entries
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, member]) => `${canonicalString(key)}:${canonicalize(member)}`);
      return `{${members.join(',')}}`;
    }
    default:
      throw new TypeError(`cannot canonicalize ${typeof value}`);
  }
}

function canonicalString(value: string): string {
  if (!value.isWellFormed()) throw new TypeError('cannot canonicalize a lone surrogate');
  return JSON.stringify(value);
}

/** UTF-8 bytes of the RFC 8785 canonical form of `value`. */
export function canonicalBytes(value: unknown): Uint8Array {
  return utf8ToBytes(canonicalize(value));
}

/** `sha256:` digest of raw bytes (for non-JSON artifacts such as compiled modules). */
export function digestBytes(bytes: Uint8Array): Digest {
  return `${DIGEST_PREFIX}${bytesToHex(sha256(bytes))}`;
}

/** `sha256:` digest of the RFC 8785 canonical form of `value`. */
export function digestJson(value: unknown): Digest {
  return digestBytes(canonicalBytes(value));
}
