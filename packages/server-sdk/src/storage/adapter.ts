/**
 * The storage adapter contract (ADR-0011, Phase 2 shared contracts §2): a dumb, versioned
 * key-value store. Adapters know nothing about tenants, features or schemas; every key they see
 * was derived by the SDK from trusted values (`keys.ts`), and all enforcement (tenant scoping,
 * schema validation, sizes, caps, grants) lives above them (`feature-store.ts`).
 *
 * Shared by every built-in adapter and checked by the conformance suite
 * (`@adaptive/server/testing`, `describeStorageAdapter`). A custom adapter must pass that suite.
 */

/** One stored entry. `version` is ≥ 1 and grows by one on every successful put. */
export interface StoredEntry {
  readonly value: Uint8Array;
  readonly version: number;
}

/** One write of an atomic {@link StorageAdapter.commit}. */
export interface CommitOp {
  readonly key: string;
  /** New value, or `null` to delete the entry. */
  readonly value: Uint8Array | null;
  /**
   * Compare-and-set precondition: the entry's current version, or `null` for "must not exist".
   * A delete with `null` only asserts absence (nothing changes).
   */
  readonly expectedVersion: number | null;
}

/** Result of {@link StorageAdapter.commit}. */
export type CommitResult =
  | {
      readonly ok: true;
      /** The new version of each op's key, in op order; `0` for deletes. */
      readonly versions: readonly number[];
    }
  | {
      readonly ok: false;
      /** Index (in op order) of an op whose precondition failed. Nothing was written. */
      readonly conflictIndex: number;
    };

/** Options of {@link StorageAdapter.scan}. */
export interface ScanOptions {
  /** Exclusive lower bound: only keys strictly after this one (a previous page's `next`). */
  readonly after?: string | undefined;
  /** Maximum items to return, 1 to {@link MAX_SCAN_LIMIT}. */
  readonly limit: number;
}

/** One page of {@link StorageAdapter.scan}. */
export interface ScanPage {
  readonly items: readonly (StoredEntry & { readonly key: string })[];
  /** Present only when more keys with the prefix follow: pass it as `after` for the next page. */
  readonly next?: string;
}

/**
 * A versioned key-value store with compare-and-set writes, atomic batches and ordered prefix
 * scans.
 *
 * - **Keys** are well-formed Unicode strings of 1 to {@link MAX_KEY_BYTES} UTF-8 bytes without
 *   U+0000. They are ordered by code point (the same as UTF-8 byte order, `COLLATE "C"` in
 *   Postgres, `BINARY` in SQLite, lexicographic in Redis). The SDK only ever produces ASCII keys.
 * - **Values** are opaque bytes, at most {@link MAX_VALUE_BYTES}. An adapter returns copies the
 *   caller may keep.
 * - **Versions** start at 1 when a key is created and grow by one on every put. A deleted key no
 *   longer exists; a later create starts again at 1.
 * - **`commit`** is all-or-nothing and linearizable per key: concurrent commits on overlapping
 *   keys never both succeed against the same version (no lost updates). Ops in one commit have
 *   distinct keys; at most {@link MAX_COMMIT_OPS} of them.
 * - **`scan`** returns entries whose key starts with `prefix` and is greater than `after`, in key
 *   order. A page is a consistent read of each entry, not necessarily a snapshot of the range.
 *
 * Invalid arguments (a bad key, too many ops, an oversized value, a limit out of range) are
 * programming errors: adapters throw a `TypeError` or `RangeError`. Backend failures reject the
 * promise with the backend's error; they are never reported as a conflict.
 */
export interface StorageAdapter {
  get(key: string): Promise<StoredEntry | null>;
  /** Atomic: every op applies or none does. */
  commit(ops: readonly CommitOp[]): Promise<CommitResult>;
  scan(prefix: string, options: ScanOptions): Promise<ScanPage>;
}

/** Longest key, in UTF-8 bytes. */
export const MAX_KEY_BYTES = 1024;
/** Largest value. The SDK's record envelope stays below it (record body ≤ 64 KiB plus fields). */
export const MAX_VALUE_BYTES: number = 128 * 1024;
/** Most ops in one {@link StorageAdapter.commit}. */
export const MAX_COMMIT_OPS = 32;
/** Largest {@link ScanOptions.limit}. */
export const MAX_SCAN_LIMIT = 1000;
/** Versions stay exact in a JavaScript number and in a Postgres `bigint`. */
const MAX_VERSION = Number.MAX_SAFE_INTEGER;

const encoder = new TextEncoder();

/** UTF-8 length of a string. */
export function utf8Length(value: string): number {
  return encoder.encode(value).byteLength;
}

/** @throws {TypeError} unless `key` is a valid adapter key */
export function assertKey(key: unknown, what = 'key'): asserts key is string {
  if (typeof key !== 'string' || key.length === 0) {
    throw new TypeError(`${what} must be a non-empty string`);
  }
  if (!key.isWellFormed()) throw new TypeError(`${what} contains a lone surrogate`);
  if (key.includes('\u0000')) throw new TypeError(`${what} contains U+0000`);
  if (utf8Length(key) > MAX_KEY_BYTES) {
    throw new RangeError(`${what} is longer than ${MAX_KEY_BYTES} UTF-8 bytes`);
  }
}

/** @throws {TypeError} unless `prefix` is empty or a valid key */
export function assertPrefix(prefix: unknown): asserts prefix is string {
  if (prefix === '') return;
  assertKey(prefix, 'prefix');
}

/** Checks the arguments of a commit. @throws {TypeError} or {RangeError} for invalid ops */
export function assertCommitOps(ops: unknown): asserts ops is readonly CommitOp[] {
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new TypeError('commit needs a non-empty array of ops');
  }
  if (ops.length > MAX_COMMIT_OPS) {
    throw new RangeError(`commit takes at most ${MAX_COMMIT_OPS} ops`);
  }
  const keys = new Set<string>();
  for (const op of ops as unknown[]) {
    if (!isRecord(op)) throw new TypeError('commit op must be an object');
    const { key, value, expectedVersion } = op;
    assertKey(key);
    if (keys.has(key)) throw new TypeError('commit ops must have distinct keys');
    keys.add(key);
    if (value !== null && !(value instanceof Uint8Array)) {
      throw new TypeError('commit op value must be a Uint8Array or null');
    }
    if (value !== null && value.byteLength > MAX_VALUE_BYTES) {
      throw new RangeError(`value is larger than ${MAX_VALUE_BYTES} bytes`);
    }
    if (expectedVersion !== null && !isVersion(expectedVersion)) {
      throw new TypeError('expectedVersion must be null or an integer ≥ 1');
    }
  }
}

/** Checks the arguments of a scan. */
export function assertScan(prefix: unknown, options: unknown): asserts options is ScanOptions {
  assertPrefix(prefix);
  if (!isRecord(options)) throw new TypeError('scan options must be an object');
  const { after, limit } = options;
  if (after !== undefined) assertKey(after, 'after');
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
    throw new RangeError('scan limit must be a positive integer');
  }
  if (limit > MAX_SCAN_LIMIT) throw new RangeError(`scan limit must be at most ${MAX_SCAN_LIMIT}`);
}

/** `true` for a non-null, non-array object (a row, an op, an options bag). */
export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `true` for a positive safe integer. */
export function isVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_VERSION;
}

/** Compares keys by code point (= UTF-8 byte order), the order every adapter scans in. */
export function compareKeys(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const x = a.charCodeAt(index);
    const y = b.charCodeAt(index);
    if (x === y) continue;
    // A surrogate (an astral code point) sorts after every BMP code unit above it.
    const xs = x >= 0xd800 && x <= 0xdfff;
    const ys = y >= 0xd800 && y <= 0xdfff;
    if (xs !== ys) return xs ? 1 : -1;
    return x - y;
  }
  return a.length - b.length;
}

/**
 * The smallest string greater than every string starting with `prefix`, or `undefined` when none
 * exists (an empty prefix, or one that is all U+10FFFF). Lets adapters turn a prefix scan into a
 * half-open key range `[prefix, upper)` that a B-tree index or a sorted set serves directly.
 */
export function prefixUpperBound(prefix: string): string | undefined {
  let rest = prefix;
  while (rest.length > 0) {
    const last = rest.codePointAt(rest.length - 1);
    // A trailing low surrogate belongs to an astral code point two code units long.
    const isLow = last !== undefined && last >= 0xdc00 && last <= 0xdfff;
    const start = isLow && rest.length >= 2 ? rest.length - 2 : rest.length - 1;
    const codePoint = rest.codePointAt(start) ?? 0;
    rest = rest.slice(0, start);
    if (codePoint === 0x10ffff) continue;
    // Skip the surrogate range: the next code point after U+D7FF is U+E000.
    const next = codePoint === 0xd7ff ? 0xe000 : codePoint + 1;
    return rest + String.fromCodePoint(next);
  }
  return undefined;
}
