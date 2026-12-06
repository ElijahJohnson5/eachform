// Semantic checks for the Phase 3 documents. Run only on schema-valid values; mirrors
// crates/protocol/src/checks.rs. Errors are plain `Error`s; `checkSemantics` wraps them as stage
// `semantic`.

import { canonicalize, digestJson } from './canonical.ts';
import { base64Decode, base64urlDecode } from './encoding.ts';
import { ProtocolError } from './errors.ts';
import type { DocumentName } from './generated/schemas.ts';
import { parseUtcSeconds } from './utc.ts';

/**
 * Longest validity window of a key certificate, in days (ADR-0010; Rust
 * `MAX_CERTIFICATE_LIFETIME_DAYS`). Verifiers refuse a longer window even when the root signed it.
 */
export const MAX_CERTIFICATE_LIFETIME_DAYS = 400;
/** {@link MAX_CERTIFICATE_LIFETIME_DAYS} in seconds: `notAfter - notBefore` may not exceed it. */
export const MAX_CERTIFICATE_LIFETIME_SECONDS: number = MAX_CERTIFICATE_LIFETIME_DAYS * 86_400;

/** Largest decoded source file. */
export const MAX_SOURCE_FILE_BYTES: number = 256 * 1024;
/** Largest decoded source bundle (all files). */
export const MAX_SOURCE_BUNDLE_BYTES: number = 1024 * 1024;
/** Most path segments of a source or artifact file. */
export const MAX_PATH_SEGMENTS = 4;
/** The source file of a compiled bundle: the manifest template. */
export const SOURCE_MANIFEST_PATH = 'feature.json';
/**
 * The built manifest of a declarative source bundle (ADR-0017): a `feature-manifest` with
 * digest-pinned files and no logic, passed through by the build worker instead of a template.
 */
export const BUILT_MANIFEST_PATH = 'manifest.json';

type JsonObject = Readonly<Record<string, unknown>>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function member(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

export function strOf(value: unknown, key: string): string {
  const found = member(value, key);
  return typeof found === 'string' ? found : '';
}

export function arrayOf(value: unknown, key: string): readonly unknown[] {
  const found = member(value, key);
  return Array.isArray(found) ? (found as unknown[]) : [];
}

export function objectOf(value: unknown, key: string): JsonObject {
  const found = member(value, key);
  if (!isObject(found)) throw new Error(`missing object \`${key}\``);
  return found;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Checks a set of relative file paths: at most {@link MAX_PATH_SEGMENTS} segments, no two equal
 * after ASCII lower-casing, and no path that is also a directory of another path.
 */
export function checkPaths(paths: Iterable<string>): void {
  const folded = new Set<string>();
  const directories = new Set<string>();
  for (const path of paths) {
    const segments = path.split('/');
    if (segments.length > MAX_PATH_SEGMENTS) {
      throw new Error(`path \`${path}\` has more than ${MAX_PATH_SEGMENTS} segments`);
    }
    // Paths are ASCII (schema pattern), so toLowerCase is ASCII lower-casing.
    const lower = path.toLowerCase();
    if (folded.has(lower)) throw new Error(`path \`${path}\` differs from another only in case`);
    folded.add(lower);
    const lowerSegments = lower.split('/');
    for (let end = 1; end < lowerSegments.length; end++) {
      directories.add(lowerSegments.slice(0, end).join('/'));
    }
  }
  const both = [...folded].filter((path) => directories.has(path)).toSorted();
  if (both.length > 0) throw new Error(`\`${String(both[0])}\` is both a file and a directory`);
}

/** Checks a schema-valid `source-bundle`. */
export function checkSourceBundle(bundle: unknown): void {
  const files = objectOf(bundle, 'files');
  checkPaths(Object.keys(files));
  const template = Object.hasOwn(files, SOURCE_MANIFEST_PATH);
  const built = Object.hasOwn(files, BUILT_MANIFEST_PATH);
  if (!template && !built) {
    throw new Error(
      `the bundle has no \`${SOURCE_MANIFEST_PATH}\` (or, for a declarative bundle, \`${BUILT_MANIFEST_PATH}\`)`,
    );
  }
  if (template && built) {
    throw new Error(
      `the bundle has both \`${SOURCE_MANIFEST_PATH}\` and \`${BUILT_MANIFEST_PATH}\``,
    );
  }
  let total = 0;
  for (const [path, text] of Object.entries(files)) {
    const bytes = base64Decode(typeof text === 'string' ? text : '');
    if (bytes === undefined) throw new Error(`files.${path} is not canonical padded base64`);
    if (bytes.length > MAX_SOURCE_FILE_BYTES) {
      throw new Error(`files.${path} is larger than ${MAX_SOURCE_FILE_BYTES} bytes`);
    }
    try {
      utf8.decode(bytes);
    } catch {
      throw new Error(`files.${path} is not UTF-8 text`);
    }
    total += bytes.length;
  }
  if (total > MAX_SOURCE_BUNDLE_BYTES) {
    throw new Error(`the files are larger than ${MAX_SOURCE_BUNDLE_BYTES} bytes in total`);
  }
}

/** Checks a schema-valid `artifact-descriptor`. */
export function checkArtifactDescriptor(descriptor: unknown): void {
  const files = objectOf(descriptor, 'files');
  checkPaths(Object.keys(files));
  const manifest = member(descriptor, 'manifest');
  const path = strOf(manifest, 'path');
  const file = Object.hasOwn(files, path) ? files[path] : undefined;
  if (file === undefined) throw new Error(`manifest.path \`${path}\` is not in files`);
  if (
    strOf(file, 'digest') !== strOf(manifest, 'digest') ||
    member(file, 'size') !== member(manifest, 'size')
  ) {
    throw new Error(`manifest does not match files.${path} (digest and size)`);
  }
}

/**
 * Checks a schema-valid `build-report`: a succeeded build has no failed stage, no failed test
 * and no error diagnostic.
 */
export function checkBuildReport(report: unknown): void {
  if (strOf(report, 'outcome') !== 'succeeded') return;
  if (arrayOf(report, 'stages').some((stage) => strOf(stage, 'outcome') === 'failed')) {
    throw new Error('a succeeded build has a failed stage');
  }
  if (arrayOf(report, 'tests').some((test) => strOf(test, 'outcome') === 'failed')) {
    throw new Error('a succeeded build has a failed test');
  }
  if (arrayOf(report, 'diagnostics').some((item) => strOf(item, 'severity') === 'error')) {
    throw new Error('a succeeded build has an error diagnostic');
  }
}

/** Parses a schema-valid `utcSeconds` member; the date must exist. */
export function timeOf(value: unknown, key: string): number {
  const text = strOf(value, key);
  const seconds = parseUtcSeconds(text);
  if (seconds === undefined) throw new Error(`${key} \`${text}\` is not a valid UTC time`);
  return seconds;
}

/** `issuedAt` and `notAfter` are real instants and the lease ends after it starts. */
function checkLease(document: unknown): void {
  if (timeOf(document, 'notAfter') <= timeOf(document, 'issuedAt')) {
    throw new Error('notAfter is not later than issuedAt');
  }
}

/** Strings that must be sorted (protocol names are ASCII) and unique. */
export function checkSortedUnique(items: readonly unknown[], at: string): void {
  const strings = items.map((item) => (typeof item === 'string' ? item : ''));
  for (let i = 1; i < strings.length; i++) {
    if ((strings[i - 1] ?? '') >= (strings[i] ?? '')) {
      throw new Error(`${at} is not sorted and unique`);
    }
  }
}

/** Checks a schema-valid `installation-snapshot`. */
export function checkInstallationSnapshot(snapshot: unknown): void {
  checkLease(snapshot);
  const installations = arrayOf(snapshot, 'installations');
  for (let i = 1; i < installations.length; i++) {
    const [a, b] = [installations[i - 1], installations[i]];
    const [ta, fa, tb, fb] = [
      strOf(a, 'tenant'),
      strOf(a, 'feature'),
      strOf(b, 'tenant'),
      strOf(b, 'feature'),
    ];
    if (ta > tb || (ta === tb && fa >= fb)) {
      throw new Error(`installations[${i}] (${tb}, ${fb}) is out of order or repeated`);
    }
  }
  const referenced = new Set<string>();
  for (const [index, installation] of installations.entries()) {
    checkSortedUnique(arrayOf(installation, 'grants'), `installations[${index}].grants`);
    const collections = arrayOf(installation, 'collections');
    checkSortedUnique(collections, `installations[${index}].collections`);
    const operations = member(installation, 'collectionOperations');
    for (const [collection, granted] of Object.entries(isObject(operations) ? operations : {})) {
      if (!collections.includes(collection)) {
        throw new Error(
          `installations[${index}].collectionOperations.${collection} is not a granted collection`,
        );
      }
      checkSortedUnique(
        Array.isArray(granted) ? (granted as unknown[]) : [],
        `installations[${index}].collectionOperations.${collection}`,
      );
    }
    referenced.add(strOf(installation, 'artifact'));
  }
  const artifacts = arrayOf(snapshot, 'artifacts');
  checkSortedUnique(artifacts, 'artifacts');
  if (
    artifacts.length !== referenced.size ||
    !artifacts.every((digest) => typeof digest === 'string' && referenced.has(digest))
  ) {
    throw new Error('artifacts is not exactly the set the installations reference');
  }
}

/** Checks a schema-valid `installation-index`. */
export function checkInstallationIndex(index: unknown): void {
  checkLease(index);
  for (const [tenant, entry] of Object.entries(objectOf(index, 'tenants'))) {
    checkSortedUnique(arrayOf(entry, 'hooks'), `tenants.${tenant}.hooks`);
    checkSortedUnique(arrayOf(entry, 'slots'), `tenants.${tenant}.slots`);
  }
}

/** Checks a schema-valid `runtime-ack`. */
export function checkRuntimeAck(ack: unknown): void {
  timeOf(ack, 'observedAt');
  const active = member(ack, 'activeGeneration');
  if ((active === undefined) !== (member(ack, 'activeSnapshot') === undefined)) {
    throw new Error('activeGeneration and activeSnapshot go together');
  }
  const state = strOf(ack, 'state');
  if ((state === 'active' || state === 'expired') && active === undefined) {
    throw new Error('an active or expired runtime names its active generation');
  }
  if (state === 'unknown' && active !== undefined) {
    throw new Error('an unknown runtime has no active generation');
  }
  const previous = member(ack, 'previousGeneration');
  if (
    previous !== undefined &&
    !(typeof active === 'number' && typeof previous === 'number' && previous < active)
  ) {
    throw new Error('previousGeneration needs a higher activeGeneration');
  }
}

/** Checks a schema-valid `runtime-health`: a `notAfter` is a real instant. */
export function checkRuntimeHealth(health: unknown): void {
  if (member(health, 'notAfter') !== undefined) timeOf(health, 'notAfter');
}

/** Checks a schema-valid `signed-envelope`: a certificate exactly when the payload is not one. */
export function checkSignedEnvelope(envelope: unknown): void {
  const isCertificate = strOf(envelope, 'payloadType') === 'eachform/key-certificate';
  if (isCertificate === (member(envelope, 'certificate') !== undefined)) {
    throw new Error(
      isCertificate
        ? 'a key certificate envelope has no certificate'
        : "the envelope needs its signing key's certificate",
    );
  }
}

/** Checks a schema-valid `key-certificate`. */
export function checkKeyCertificate(certificate: unknown): void {
  const notBefore = timeOf(certificate, 'notBefore');
  const notAfter = timeOf(certificate, 'notAfter');
  if (notAfter <= notBefore) {
    throw new Error('notAfter is not later than notBefore');
  }
  if (notAfter - notBefore > MAX_CERTIFICATE_LIFETIME_SECONDS) {
    throw new Error(`the certificate is valid for more than ${MAX_CERTIFICATE_LIFETIME_DAYS} days`);
  }
  if (strOf(certificate, 'keyId') === strOf(certificate, 'issuer')) {
    throw new Error('a key cannot certify itself');
  }
}

/** Checks a schema-valid `trust-root`: key ids are unique. */
export function checkTrustRoot(trust: unknown): void {
  const seen = new Set<string>();
  for (const root of arrayOf(trust, 'roots')) {
    const keyId = strOf(root, 'keyId');
    if (seen.has(keyId)) throw new Error(`root \`${keyId}\` is listed twice`);
    seen.add(keyId);
  }
}

/** Checks a schema-valid `signing-key`: the private key ends with the public key. */
export function checkSigningKey(file: unknown): void {
  const privateKey = base64urlDecode(strOf(file, 'privateKey'));
  const publicKey = base64urlDecode(strOf(file, 'publicKey'));
  const tail = privateKey?.subarray(privateKey.length - (publicKey?.length ?? 0));
  if (
    privateKey === undefined ||
    publicKey === undefined ||
    tail === undefined ||
    tail.length !== publicKey.length ||
    !tail.every((byte, i) => byte === publicKey[i])
  ) {
    throw new Error('publicKey is not the public part of privateKey');
  }
}

/**
 * Checks a schema-valid `runtime-sync-response`: both envelopes are well formed and the index
 * belongs to the snapshot (object digest, generation, app, environment).
 */
export function checkRuntimeSyncResponse(response: unknown): void {
  const snapshot = member(response, 'snapshot');
  const index = member(response, 'index');
  try {
    checkSignedEnvelope(snapshot);
  } catch (error) {
    throw new Error(`snapshot: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  try {
    checkSignedEnvelope(index);
  } catch (error) {
    throw new Error(`index: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  const snapshotPayload = member(snapshot, 'payload');
  const indexPayload = member(index, 'payload');
  if (strOf(indexPayload, 'snapshot') !== digestJson(snapshotPayload)) {
    throw new Error("the index does not name the snapshot's object digest");
  }
  for (const key of ['generation', 'app', 'environment']) {
    const [a, b] = [member(indexPayload, key), member(snapshotPayload, key)];
    const same = a === undefined || b === undefined ? a === b : canonicalize(a) === canonicalize(b);
    if (!same) {
      throw new Error(`the index and the snapshot differ in \`${key}\``);
    }
  }
}

/** Parses a schema-valid `utcInstant` (optional fraction) member to whole seconds. */
function instantOf(value: unknown, key: string): number {
  const text = strOf(value, key);
  const dot = text.indexOf('.');
  const seconds = parseUtcSeconds(dot === -1 ? text : `${text.slice(0, dot)}Z`);
  if (seconds === undefined) throw new Error(`${key} \`${text}\` is not a valid UTC time`);
  return seconds;
}

/** The semantic checks of another document (passed in by `checkSemantics`, avoiding an import cycle). */
export type NestedCheck = (name: DocumentName, value: unknown) => void;

/** Runs `document`'s semantic checks on an embedded member. */
function embedded(value: unknown, key: string, document: DocumentName, nested: NestedCheck): void {
  const found = member(value, key);
  if (found === undefined || found === null) return;
  try {
    nested(document, found);
  } catch (error) {
    const message =
      error instanceof ProtocolError ? error.message.replace(/^semantic: /u, '') : String(error);
    throw new Error(`${key}: ${message}`, { cause: error });
  }
}

/** Checks a schema-valid `build-lease`. */
export function checkBuildLease(lease: unknown, nested: NestedCheck): void {
  instantOf(lease, 'leaseExpiresAt');
  if (strOf(member(lease, 'source'), 'feature') !== strOf(lease, 'feature')) {
    throw new Error('source.feature is not the leased feature');
  }
  embedded(lease, 'source', 'source-bundle', nested);
  embedded(lease, 'contract', 'contract-bundle', nested);
}

/** Checks a schema-valid `build-heartbeat-response`. */
export function checkBuildHeartbeatResponse(response: unknown): void {
  instantOf(response, 'leaseExpiresAt');
}

/** Checks a schema-valid `build-complete-request`. */
export function checkBuildCompleteRequest(request: unknown, nested: NestedCheck): void {
  const succeeded = strOf(request, 'outcome') === 'succeeded';
  const descriptor = member(request, 'descriptor');
  if (succeeded !== (descriptor !== undefined)) {
    throw new Error('a descriptor is sent exactly with a succeeded outcome');
  }
  embedded(request, 'descriptor', 'artifact-descriptor', nested);
  if (descriptor !== undefined) {
    const report = member(member(descriptor, 'build'), 'report');
    const sent = member(request, 'report');
    if (report === undefined || sent === undefined || canonicalize(report) !== canonicalize(sent)) {
      throw new Error("descriptor.build.report is not the completion's report");
    }
  }
}

/** Checks a schema-valid `build-status`. */
export function checkBuildStatus(status: unknown, nested: NestedCheck): void {
  const digest = member(status, 'artifactDigest');
  if (digest !== undefined && digest !== null && strOf(status, 'state') !== 'succeeded') {
    throw new Error('only a succeeded build has an artifactDigest');
  }
  embedded(status, 'report', 'build-report', nested);
}

/** Checks a schema-valid `installation-state`. */
export function checkInstallationState(state: unknown): void {
  const observed = member(state, 'observed');
  const at = member(observed, 'at');
  if (at !== undefined && at !== null) instantOf(observed, 'at');
}
