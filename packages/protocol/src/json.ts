import { utf8ToBytes } from '@noble/hashes/utils.js';

import { ProtocolError } from './errors.ts';
import { parseStrictJson } from './strict-json.ts';

/** Byte and depth limits for one wire document. */
export interface Limits {
  /** Maximum size in bytes, as received. */
  readonly maxBytes: number;
  /** Maximum nesting depth of arrays/objects. A top-level object is depth 1. */
  readonly maxDepth: number;
}

const OPEN_BRACKET = 0x5b;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACKET = 0x5d;
const CLOSE_BRACE = 0x7d;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;

/**
 * Rejects `bytes` that exceed `limits`, before any JSON parser sees them. Depth counts `[` and `{`
 * outside strings; malformed input is left for the parser. Byte-for-byte the same state machine
 * as `check_limits` in crates/protocol.
 *
 * @throws {ProtocolError} stage `limits`
 */
export function checkLimits(bytes: Uint8Array, limits: Limits): void {
  if (bytes.length > limits.maxBytes) {
    throw new ProtocolError(
      'limits',
      `document is ${bytes.length} bytes, limit is ${limits.maxBytes}`,
    );
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const byte of bytes) {
    if (inString) {
      if (escaped) escaped = false;
      else if (byte === BACKSLASH) escaped = true;
      else if (byte === QUOTE) inString = false;
      continue;
    }
    if (byte === QUOTE) {
      inString = true;
    } else if (byte === OPEN_BRACKET || byte === OPEN_BRACE) {
      depth += 1;
      if (depth > limits.maxDepth) {
        throw new ProtocolError('limits', `nesting depth exceeds ${limits.maxDepth}`);
      }
    } else if ((byte === CLOSE_BRACKET || byte === CLOSE_BRACE) && depth > 0) {
      depth -= 1;
    }
  }
}

/**
 * Converts wire input to bytes. Strings must be well-formed UTF-16 (a lone surrogate has no UTF-8
 * encoding and would otherwise be replaced silently).
 *
 * @throws {ProtocolError} stage `parse`
 */
export function toBytes(input: Uint8Array | string): Uint8Array {
  if (typeof input !== 'string') return input;
  if (!input.isWellFormed()) throw new ProtocolError('parse', 'input contains a lone surrogate');
  return utf8ToBytes(input);
}

// fatal: invalid UTF-8 throws. ignoreBOM: keep a leading U+FEFF so JSON.parse rejects it,
// as serde_json does; the default would strip it silently.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Parses UTF-8 bytes as strict I-JSON (RFC 7493) with the same acceptance as `parse_strict` in
 * crates/protocol: invalid UTF-8, a byte-order mark, lone surrogates (escaped or not), numbers
 * outside the double range, trailing data and duplicate member names (at any depth, compared
 * after unescaping) are rejected. See {@link parseStrictJson} and the JSON profile in the
 * protocol README.
 *
 * @throws {ProtocolError} stage `parse`
 */
export function parseJson(bytes: Uint8Array): unknown {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    throw new ProtocolError('parse', 'input is not valid UTF-8');
  }
  return parseStrictJson(text);
}
