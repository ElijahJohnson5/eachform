import type { GuardResult } from './guard.ts';

/** `reasonCode` pattern from the shared contracts. */
export const REASON_CODE_PATTERN: RegExp = /^[a-z0-9_.-]{1,64}$/;
/** Maximum `message` length in Unicode code points. */
export const MAX_MESSAGE_CODE_POINTS = 500;
/** Maximum serialized result size in UTF-8 bytes. */
export const MAX_RESULT_BYTES: number = 16 * 1024;
/** Maximum serialized envelope size in UTF-8 bytes (enforced by the host before execution). */
export const MAX_ENVELOPE_BYTES: number = 64 * 1024;

const ALLOWED_KEYS = new Set(['allowed', 'reasonCode', 'message']);

/** UTF-8 byte length without relying on `TextEncoder` (not guaranteed in every guest engine). */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint < 0x80) {
      bytes += 1;
    } else if (codePoint < 0x800) {
      bytes += 2;
    } else if (codePoint < 0x10000) {
      bytes += 3;
    } else {
      bytes += 4;
    }
  }
  return bytes;
}

/** Length in Unicode code points (matches Rust's `chars().count()` on the host). */
export function codePointLength(text: string): number {
  return Array.from(text).length;
}

/**
 * Checks a guard result against the contract and returns its canonical serialization.
 *
 * This runs inside the guest to give authors an early, descriptive error. It is **not** a
 * security boundary: the host validates every result independently.
 */
export function serializeGuardResult(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('guard result must be an object');
  }
  const record = new Map<string, unknown>(Object.entries(value));
  for (const key of record.keys()) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new TypeError(`guard result has unknown field "${key}"`);
    }
  }
  const allowed = record.get('allowed');
  const reasonCode = record.get('reasonCode');
  const message = record.get('message');
  if (typeof allowed !== 'boolean') {
    throw new TypeError('guard result "allowed" must be a boolean');
  }
  const result: { allowed: boolean; reasonCode?: string; message?: string } = { allowed };
  if (reasonCode !== undefined) {
    if (typeof reasonCode !== 'string' || !REASON_CODE_PATTERN.test(reasonCode)) {
      throw new TypeError(`guard result "reasonCode" must match ${REASON_CODE_PATTERN.source}`);
    }
    result.reasonCode = reasonCode;
  }
  if (message !== undefined) {
    if (typeof message !== 'string' || codePointLength(message) > MAX_MESSAGE_CODE_POINTS) {
      throw new TypeError(
        `guard result "message" must be a string of at most ${MAX_MESSAGE_CODE_POINTS} characters`,
      );
    }
    result.message = message;
  }
  const json = JSON.stringify(result);
  if (utf8ByteLength(json) > MAX_RESULT_BYTES) {
    throw new RangeError(`guard result exceeds ${MAX_RESULT_BYTES} bytes`);
  }
  return json;
}

/** Narrows an unknown value to a valid `GuardResult` (used by tests and tooling). */
export function isGuardResult(value: unknown): value is GuardResult {
  try {
    serializeGuardResult(value);
    return true;
  } catch {
    return false;
  }
}
