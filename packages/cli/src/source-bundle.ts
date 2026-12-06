/**
 * Builds a feature's canonical `source-bundle` from a directory (`eachform feature push`), the
 * same JSON the web upload sends (`protocol/README.md`, Builds and artifacts).
 *
 * Packing follows the build worker's rules (`docs/phase3/build-worker.md`, "Packing a directory";
 * `SourceBundle::from_dir`): take the layout files (`feature.json` or, for a declarative bundle
 * such as `eachform plan build` writes, `manifest.json`; `storage.json`, `.json` files directly in
 * `ui/`, `pages/`, `regions/` or `navigation/`, `.ts` files anywhere under `hooks/`, `tests/acceptance.json` and `.md` files
 * anywhere); skip hidden entries, `node_modules/`, `dist/`, `*.test.ts` and anything off the
 * layout (reported as skipped). A declarative bundle is pushed byte for byte: the build worker
 * passes its manifest through unchanged (ADR-0017).
 *
 * The directory is untrusted input. The walk never follows a symlink: a symlink or special file
 * (socket, FIFO, device) on the layout, or a symlink in place of a layout directory, is an error;
 * one off the layout is skipped, never read. Files are opened with `O_NOFOLLOW` and re-checked
 * after opening, so a file swapped for a symlink mid-walk is refused, and sizes are checked before
 * reading. The result is validated with the protocol's `source-bundle` checks (paths, extensions,
 * counts, sizes, UTF-8, `feature.json`, case clashes).
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { join } from 'node:path';

import {
  MAX_PATH_SEGMENTS,
  MAX_SOURCE_BUNDLE_BYTES,
  BUILT_MANIFEST_PATH,
  MAX_SOURCE_FILE_BYTES,
  ProtocolError,
  SOURCE_MANIFEST_PATH,
  base64Encode,
  canonicalBytes,
  digestJson,
  parseDocument,
} from '@eachform/protocol';
import type { SourceBundle } from '@eachform/protocol';

import { CliError } from './errors.ts';

/** Most files a bundle may hold (`source-bundle` schema). */
export const MAX_SOURCE_FILES = 64;
const FEATURE_ID = /^[a-z][a-z0-9-]{0,62}$/u;
/** One path segment of the protocol's `bundlePath`: `[A-Za-z0-9_-]` runs joined by single dots. */
const SEGMENT = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/u;
/** Directories the packer never enters (as the build worker's). */
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist']);
/** Directories that hold layout files: a symlink in their place is an error, not a skip. */
const LAYOUT_DIRECTORIES = new Set(['ui', 'pages', 'regions', 'navigation', 'hooks', 'tests']);

/** Whether `segments` is a layout file (the build worker's `check_layout`). */
function onLayout(segments: readonly string[]): boolean {
  if (!segments.every((segment) => SEGMENT.test(segment))) return false;
  const name = segments.at(-1) ?? '';
  if (name.endsWith('.md')) return true;
  if (name.endsWith('.test.ts')) return false;
  const [first, second] = segments;
  if (segments.length === 1) {
    return name === SOURCE_MANIFEST_PATH || name === BUILT_MANIFEST_PATH || name === 'storage.json';
  }
  if (first === 'ui' || first === 'pages' || first === 'regions' || first === 'navigation') {
    return segments.length === 2 && name.endsWith('.json');
  }
  if (first === 'hooks') return name.endsWith('.ts');
  return segments.length === 2 && first === 'tests' && second === 'acceptance.json';
}

export interface BuiltBundle {
  readonly bundle: SourceBundle;
  /** Canonical bytes: what is sent. */
  readonly bytes: Uint8Array;
  /** `digestJson(bundle)`: the draft's source digest. */
  readonly sourceDigest: string;
  /** Entries left out: hidden, `node_modules/`, `dist/`, tests and anything off the layout. */
  readonly skipped: readonly string[];
}

function relative(segments: readonly string[]): string {
  return segments.join('/');
}

function readRegularFile(path: string, display: string): Uint8Array {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'error';
    throw new CliError(
      code === 'ELOOP'
        ? `${display} is a symlink; symlinks are not allowed`
        : `cannot read ${display} (${code})`,
    );
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new CliError(`${display} is not a regular file`);
    if (stats.size > MAX_SOURCE_FILE_BYTES) {
      throw new CliError(`${display} is larger than ${MAX_SOURCE_FILE_BYTES} bytes`);
    }
    const buffer = Buffer.alloc(stats.size + 1);
    let read = 0;
    for (;;) {
      const n = readSync(fd, buffer, read, buffer.length - read, read);
      if (n === 0) break;
      read += n;
      if (read > MAX_SOURCE_FILE_BYTES) {
        throw new CliError(`${display} is larger than ${MAX_SOURCE_FILE_BYTES} bytes`);
      }
      if (read === buffer.length) break;
    }
    return Uint8Array.from(buffer.subarray(0, read));
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads `directory` into a validated source bundle for `feature` (default: the `id` of
 * `feature.json`, or of `manifest.json` for a declarative bundle).
 *
 * @throws {CliError} naming the offending path
 */
export function buildSourceBundle(directory: string, feature?: string): BuiltBundle {
  let root: string;
  try {
    root = realpathSync(directory);
  } catch {
    throw new CliError(`cannot open the feature directory ${directory}`);
  }
  if (!lstatSync(root).isDirectory()) throw new CliError(`${directory} is not a directory`);

  const files = new Map<string, Uint8Array>();
  const skipped: string[] = [];
  let total = 0;

  const walk = (absolute: string, segments: readonly string[]): void => {
    const entries = readdirSync(absolute, { withFileTypes: true }).toSorted((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const path = [...segments, entry.name];
      const display = relative(path);
      const full = join(absolute, entry.name);
      // lstat, never stat: the type of the entry itself, not of what a link points to.
      const stats = lstatSync(full);
      if (
        entry.name.startsWith('.') ||
        (stats.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name))
      ) {
        skipped.push(stats.isDirectory() ? `${display}/` : display);
        continue;
      }
      if (stats.isDirectory()) {
        if (path.length < MAX_PATH_SEGMENTS) walk(full, path);
        else skipped.push(`${display}/`);
        continue;
      }
      const layoutDirectory = segments.length === 0 && LAYOUT_DIRECTORIES.has(entry.name);
      if (!onLayout(path) && !layoutDirectory) {
        skipped.push(display);
        continue;
      }
      if (stats.isSymbolicLink()) {
        throw new CliError(
          `${display} is a symlink; symlinks are not packed (copy the file instead)`,
        );
      }
      if (!stats.isFile()) {
        throw new CliError(
          `${display} is not a regular file (sockets, FIFOs and devices are not packed)`,
        );
      }
      if (files.size >= MAX_SOURCE_FILES) {
        throw new CliError(`the feature has more than ${MAX_SOURCE_FILES} files`);
      }
      if (stats.size > MAX_SOURCE_FILE_BYTES) {
        throw new CliError(`${display} is larger than ${MAX_SOURCE_FILE_BYTES} bytes`);
      }
      const bytes = readRegularFile(full, display);
      total += bytes.length;
      if (total > MAX_SOURCE_BUNDLE_BYTES) {
        throw new CliError(`the files are larger than ${MAX_SOURCE_BUNDLE_BYTES} bytes in total`);
      }
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new CliError(`${display} is not UTF-8 text`);
      }
      files.set(display, bytes);
    }
  };
  walk(root, []);

  if (files.has(SOURCE_MANIFEST_PATH) && files.has(BUILT_MANIFEST_PATH)) {
    throw new CliError(
      `${directory} has both ${SOURCE_MANIFEST_PATH} (a template to build) and ${BUILT_MANIFEST_PATH} (a declarative bundle); keep one`,
    );
  }
  const manifestPath = files.has(SOURCE_MANIFEST_PATH) ? SOURCE_MANIFEST_PATH : BUILT_MANIFEST_PATH;
  const manifest = files.get(manifestPath);
  if (!manifest) {
    throw new CliError(
      `${directory} has no ${SOURCE_MANIFEST_PATH} (or, for a declarative bundle, ${BUILT_MANIFEST_PATH})`,
    );
  }
  let declared: unknown;
  try {
    declared = Reflect.get(JSON.parse(new TextDecoder().decode(manifest)) ?? {}, 'id');
  } catch {
    throw new CliError(`${manifestPath} is not valid JSON`);
  }
  const id = feature ?? (typeof declared === 'string' ? declared : undefined);
  if (id === undefined) {
    throw new CliError(`${manifestPath} has no "id"; pass --feature`);
  }
  if (!FEATURE_ID.test(id)) throw new CliError(`invalid feature id ${JSON.stringify(id)}`);
  if (typeof declared === 'string' && declared !== id) {
    throw new CliError(`--feature ${id} does not match ${manifestPath}'s id ${declared}`);
  }

  const bundle = {
    protocol: 1,
    feature: id,
    files: Object.fromEntries([...files].map(([path, bytes]) => [path, base64Encode(bytes)])),
  };
  const bytes = canonicalBytes(bundle);
  let validated: SourceBundle;
  try {
    validated = parseDocument('source-bundle', bytes);
  } catch (error) {
    if (error instanceof ProtocolError) {
      throw new CliError(
        `the feature is not a valid source bundle (${error.stage}): ${error.message}`,
      );
    }
    throw error;
  }
  return { bundle: validated, bytes, sourceDigest: digestJson(validated), skipped };
}
