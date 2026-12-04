/**
 * Storage key derivation (Phase 2 shared contracts §2). Keys are built **only** here, and only
 * from trusted values: app and environment from the server config, tenant from `resolveContext`,
 * feature and collection from the feature's declaration, record ids and index values after
 * validation. Every segment is checked against its pattern and length, then escaped, so no value
 * can contain the `/` separator or otherwise step outside its prefix.
 *
 * Layout (`<…>` are escaped segments):
 *
 * ```text
 * adaptive/v1/<app>/<env>/<tenant>/<feature>/<collection>/r/<recordId>               record
 * adaptive/v1/<app>/<env>/<tenant>/<feature>/<collection>/i/<field>/<value>/<recordId> index entry
 * adaptive/v1/<app>/<env>/<tenant>/<feature>/<collection>/m                          tenant meta (record count)
 * adaptive/v1/<app>/<env>/_schema/<feature>/<collection>                             collection schema registry
 * adaptive/v1/<app>/<env>/<tenant>/_sys/<namespace>/<segment>…                       reserved for SDK internals
 * ```
 *
 * The reserved `_schema` and `_sys` segments cannot collide with a tenant or a feature: tenant
 * ids start with `[A-Za-z0-9]` (`opaqueId`) and feature ids with `[a-z]`, and escaping never
 * produces a leading `_` from either.
 */

import { createHash } from 'node:crypto';

import { utf8Length } from './adapter.ts';

// Stored identity, not a missed rename: existing feature records live under this prefix.
/** Root of every key the SDK writes; the `v1` is the key layout version. */
export const KEY_ROOT = 'adaptive/v1';

/** Kinds of trusted key segments. */
export type SegmentKind =
  | 'appId'
  | 'environment'
  | 'tenantId'
  | 'actorId'
  | 'feature'
  | 'collection'
  | 'field'
  | 'recordId'
  | 'namespace';

/** Patterns of the trusted inputs (protocol `opaqueId`, `environmentName`, `featureId`; draft §1). */
export const PATTERNS: Readonly<Record<SegmentKind, RegExp>> = {
  appId: /^[A-Za-z0-9][A-Za-z0-9._:@|/+=-]{0,127}$/,
  environment: /^[a-z][a-z0-9-]{0,31}$/,
  tenantId: /^[A-Za-z0-9][A-Za-z0-9._:@|/+=-]{0,127}$/,
  actorId: /^[A-Za-z0-9][A-Za-z0-9._:@|/+=-]{0,127}$/,
  feature: /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/,
  collection: /^[a-z][a-zA-Z0-9]{0,31}$/,
  field: /^[a-z][a-zA-Z0-9]{0,31}$/,
  recordId: /^[A-Za-z0-9_-]{1,64}$/,
  namespace: /^[a-z][a-z0-9-]{0,31}$/,
};

/** Longest raw value per segment kind, before escaping. */
const MAX_LENGTH: Readonly<Record<SegmentKind, number>> = {
  appId: 128,
  environment: 32,
  tenantId: 128,
  actorId: 128,
  feature: 64,
  collection: 32,
  field: 32,
  recordId: 64,
  namespace: 32,
};

/** Longest escaped segment (an escaped 128-character `opaqueId` is at most 384). */
const MAX_SEGMENT_LENGTH = 384;
/** Strings longer than this (escaped) are indexed by their SHA-256 instead. */
const MAX_INLINE_INDEX_VALUE = 128;

/** A segment value failed validation. Never carries the value itself. */
export class KeyError extends Error {
  readonly kind: SegmentKind | 'indexValue' | 'segment';

  constructor(kind: KeyError['kind'], message: string) {
    super(message);
    this.name = 'KeyError';
    this.kind = kind;
  }
}

const UNRESERVED = /^[A-Za-z0-9_.-]$/;
const encoder = new TextEncoder();

/**
 * Escapes one segment: `[A-Za-z0-9_.-]` stay, every other UTF-8 byte (including `%` and `/`)
 * becomes `%XX`. Injective, ASCII-only and free of `/`, so segments cannot run together or be
 * confused with the separator.
 */
export function escapeSegment(value: string): string {
  if (value.length === 0) throw new KeyError('segment', 'key segment must not be empty');
  if (!value.isWellFormed()) throw new KeyError('segment', 'key segment has a lone surrogate');
  const out = percentEncode(value);
  if (out.length > MAX_SEGMENT_LENGTH) throw new KeyError('segment', 'key segment is too long');
  return out;
}

function percentEncode(value: string): string {
  let out = '';
  for (const char of value) {
    if (UNRESERVED.test(char)) {
      out += char;
      continue;
    }
    for (const byte of encoder.encode(char)) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  // `.` and `..` would read like path navigation to a human or a tool: escape them too.
  return out === '.' || out === '..' ? out.replaceAll('.', '%2E') : out;
}

/** Validates a trusted input against its pattern and length, then escapes it. */
export function segment(kind: SegmentKind, value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_LENGTH[kind] || !PATTERNS[kind].test(value)) {
    throw new KeyError(kind, `invalid ${kind}`);
  }
  return escapeSegment(value);
}

/** `true` if `value` is a valid record id. */
export function isRecordId(value: unknown): value is string {
  return typeof value === 'string' && PATTERNS.recordId.test(value);
}

/** An index value: top-level scalar fields only (draft §1). */
export type IndexValue = string | number | boolean;

/**
 * Encodes an index value as one segment, tagged by type so `"1"`, `1` and `true` never meet:
 * `s.<escaped>` for short strings, `h.<sha256 hex>` for long ones, `n.<number>`, `b.true` /
 * `b.false`. Equality only; queries re-check the record's actual value, so a hash can never
 * return a wrong record.
 */
export function encodeIndexValue(value: unknown): string {
  switch (typeof value) {
    case 'string': {
      if (!value.isWellFormed())
        throw new KeyError('indexValue', 'index value has a lone surrogate');
      if (value.length <= MAX_INLINE_INDEX_VALUE) {
        const escaped = percentEncode(value);
        if (escaped.length <= MAX_INLINE_INDEX_VALUE) return `s.${escaped}`;
      }
      return `h.${createHash('sha256').update(value, 'utf8').digest('hex')}`;
    }
    case 'number':
      if (!Number.isFinite(value)) throw new KeyError('indexValue', 'index value is not finite');
      return `n.${escapeSegment(String(value === 0 ? 0 : value))}`;
    case 'boolean':
      return value ? 'b.true' : 'b.false';
    default:
      throw new KeyError('indexValue', 'index values are strings, numbers or booleans');
  }
}

/** The trusted scope of every key: one app environment. */
export interface KeyScope {
  readonly appId: string;
  readonly environment: string;
}

/** Key builder for one tenant's view of one feature collection. */
export interface CollectionKeys {
  /** Prefix of every record (ends with `/`). */
  readonly records: string;
  /** The tenant's meta entry for this collection (record count). */
  readonly meta: string;
  record(id: string): string;
  /** Prefix of index entries for `field = value` (ends with `/`). */
  indexPrefix(field: string, value: unknown): string;
  indexEntry(field: string, value: unknown, id: string): string;
}

function join(parts: readonly string[]): string {
  const key = parts.join('/');
  // Adapters accept up to 1024 bytes; the segment limits keep keys far below that.
  if (utf8Length(key) > 1024) throw new KeyError('segment', 'key is too long');
  return key;
}

/** `adaptive/v1/<app>/<env>/` */
export function scopePrefix(scope: KeyScope): string {
  return `${join([KEY_ROOT, segment('appId', scope.appId), segment('environment', scope.environment)])}/`;
}

/** `adaptive/v1/<app>/<env>/<tenant>/` */
export function tenantPrefix(scope: KeyScope, tenantId: string): string {
  return `${scopePrefix(scope)}${segment('tenantId', tenantId)}/`;
}

/** Keys of one collection for one tenant. */
export function collectionKeys(
  scope: KeyScope,
  tenantId: string,
  feature: string,
  collection: string,
): CollectionKeys {
  const base = join([
    tenantPrefix(scope, tenantId).slice(0, -1),
    segment('feature', feature),
    segment('collection', collection),
  ]);
  return {
    records: `${base}/r/`,
    meta: `${base}/m`,
    record: (id) => join([base, 'r', segment('recordId', id)]),
    indexPrefix: (field, value) =>
      `${join([base, 'i', segment('field', field), encodeIndexValue(value)])}/`,
    indexEntry: (field, value, id) =>
      join([base, 'i', segment('field', field), encodeIndexValue(value), segment('recordId', id)]),
  };
}

/**
 * One tenant's schema registry entry for one feature collection:
 * `<tenant>/_sys/schema/<feature>/<collection>`. Per tenant (WP-P2R finding 6): the versions a
 * tenant's records were written under bind only that tenant, so one forged or mistaken runtime
 * answer can never lock every tenant out of a feature's later versions.
 */
export function schemaRegistryKey(
  scope: KeyScope,
  tenantId: string,
  feature: string,
  collection: string,
): string {
  return systemKey(scope, tenantId, 'schema', [
    segment('feature', feature),
    segment('collection', collection),
  ]);
}

/** The prefix of every {@link systemKey} of one tenant and namespace (ends with `/`). */
export function systemPrefix(scope: KeyScope, tenantId: string, namespace: string): string {
  return `${join([
    tenantPrefix(scope, tenantId).slice(0, -1),
    '_sys',
    segment('namespace', namespace),
  ])}/`;
}

/**
 * A tenant-scoped key for SDK internals outside feature collections (for example action
 * idempotency results): `<tenant>/_sys/<namespace>/<parts…>`. `namespace` is kebab-case;
 * every part is escaped like any other segment.
 */
export function systemKey(
  scope: KeyScope,
  tenantId: string,
  namespace: string,
  parts: readonly string[],
): string {
  if (parts.length === 0 || parts.length > 8) {
    throw new KeyError('segment', 'a system key has 1 to 8 parts');
  }
  return join([
    tenantPrefix(scope, tenantId).slice(0, -1),
    '_sys',
    segment('namespace', namespace),
    ...parts.map((part) => escapeSegment(part)),
  ]);
}
