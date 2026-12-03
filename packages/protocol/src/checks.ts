// Semantic checks for the Phase 3 documents. Run only on schema-valid values; mirrors
// crates/protocol/src/checks.rs. Errors are plain `Error`s; `checkSemantics` wraps them as stage
// `semantic`.

import { base64Decode } from './encoding.ts';

/** Largest decoded source file. */
export const MAX_SOURCE_FILE_BYTES: number = 256 * 1024;
/** Largest decoded source bundle (all files). */
export const MAX_SOURCE_BUNDLE_BYTES: number = 1024 * 1024;
/** Most path segments of a source or artifact file. */
export const MAX_PATH_SEGMENTS = 4;
/** The source file every bundle has: the manifest template. */
export const SOURCE_MANIFEST_PATH = 'feature.json';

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
  if (!Object.hasOwn(files, SOURCE_MANIFEST_PATH)) {
    throw new Error(`the bundle has no \`${SOURCE_MANIFEST_PATH}\``);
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
