/**
 * Web upload of a feature's source directory (phase3-shared-contracts §2). The browser reads the
 * picked directory and builds the same JSON source bundle the CLI pushes; the server never
 * unpacks an archive. These checks only save a round trip: `drafts::push` on the server
 * validates every bundle authoritatively.
 */

/** Limits of contracts §2 (mirrors `apps/management/src/actions/drafts.rs`). */
export const BUNDLE_LIMITS = {
  maxFiles: 64,
  maxFileBytes: 256 * 1024,
  maxSourceBytes: 1024 * 1024,
  maxDepth: 4,
  maxPathLength: 255,
  extensions: ['.json', '.ts', '.md'],
} as const;

/** Directories a feature checkout has that are never source (build output, dependencies). */
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'coverage']);

/** A file of the picked directory, with its path relative to that directory. */
export interface PickedFile {
  readonly path: string;
  readonly size: number;
  /** The contents; `null` when the file was not read (too large, or not source). */
  readonly bytes: Uint8Array | null;
}

export interface SourceBundle {
  readonly protocol: 1;
  readonly feature: string;
  readonly files: Readonly<Record<string, string>>;
}

export type BundleCheck =
  | {
      readonly ok: true;
      readonly bundle: SourceBundle;
      /** Paths left out because they are not source (wrong extension, hidden, build output). */
      readonly skipped: readonly string[];
      readonly totalBytes: number;
    }
  | {
      readonly ok: false;
      readonly problems: readonly string[];
      readonly skipped: readonly string[];
    };

const FEATURE_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** `[A-Za-z0-9_-]` runs joined by single dots (protocol/README.md, source bundle). */
const SEGMENT = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

/**
 * The path of a picked file relative to the picked directory: `webkitRelativePath` starts with
 * the directory's own name, which is not part of the bundle.
 */
export function relativePath(webkitRelativePath: string): string {
  const slash = webkitRelativePath.indexOf('/');
  return slash === -1 ? webkitRelativePath : webkitRelativePath.slice(slash + 1);
}

/** Whether `path` is a bundle path the server accepts (`support::paths::is_bundle_path`). */
export function isBundlePath(path: string): boolean {
  const segments = path.split('/');
  return (
    path.length <= BUNDLE_LIMITS.maxPathLength &&
    segments.length <= BUNDLE_LIMITS.maxDepth &&
    segments.every(
      (segment) => segment !== '' && !segment.startsWith('.') && SEGMENT.test(segment),
    ) &&
    BUNDLE_LIMITS.extensions.some(
      (extension) =>
        path.endsWith(extension) &&
        path.length > extension.length &&
        !path.endsWith(`/${extension}`),
    )
  );
}

/** Whether a picked path is clearly not source and is left out (and listed as skipped). */
export function isSkipped(path: string): boolean {
  const segments = path.split('/');
  const directories = segments.slice(0, -1);
  const name = segments.at(-1) ?? '';
  return (
    segments.some((segment) => segment.startsWith('.')) ||
    directories.some((directory) => SKIPPED_DIRECTORIES.has(directory)) ||
    !BUNDLE_LIMITS.extensions.some((extension) => name.endsWith(extension)) ||
    name === 'package.json' ||
    name === 'package-lock.json' ||
    name.startsWith('tsconfig')
  );
}

/** Base64 of bytes, without relying on `Uint8Array.prototype.toBase64`. */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks picked files against the bundle rules and builds the bundle. The feature id comes
 * from `feature.json`'s `id`, which must match `expectedFeature` when given (uploading a new
 * revision of a known feature).
 */
export function buildBundle(files: readonly PickedFile[], expectedFeature?: string): BundleCheck {
  const problems: string[] = [];
  const skipped: string[] = [];
  const included: PickedFile[] = [];

  for (const file of files) {
    if (isSkipped(file.path)) {
      skipped.push(file.path);
    } else {
      included.push(file);
    }
  }
  included.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  if (included.length === 0) problems.push('No source files (.json, .ts, .md) in this directory.');
  if (included.length > BUNDLE_LIMITS.maxFiles) {
    problems.push(`${included.length} files; a bundle has at most ${BUNDLE_LIMITS.maxFiles}.`);
  }

  let totalBytes = 0;
  const encoded: Record<string, string> = {};
  for (const file of included) {
    if (!isBundlePath(file.path)) {
      problems.push(
        `${file.path}: not an allowed path (at most ${BUNDLE_LIMITS.maxDepth} levels, letters, digits, ".", "_" and "-").`,
      );
      continue;
    }
    if (file.bytes === null || file.size > BUNDLE_LIMITS.maxFileBytes) {
      problems.push(
        `${file.path}: ${file.size} bytes; files are at most ${BUNDLE_LIMITS.maxFileBytes}.`,
      );
      continue;
    }
    if (!isUtf8(file.bytes)) {
      problems.push(`${file.path}: not UTF-8 text.`);
      continue;
    }
    totalBytes += file.bytes.length;
    encoded[file.path] = toBase64(file.bytes);
  }
  const lower = new Map<string, string>();
  for (const path of Object.keys(encoded)) {
    const folded = path.toLowerCase();
    const clash = lower.get(folded);
    if (clash !== undefined) problems.push(`${clash} and ${path} differ only in case.`);
    lower.set(folded, path);
    const asDirectory = Object.keys(encoded).find((other) => other.startsWith(`${path}/`));
    if (asDirectory !== undefined) problems.push(`${path} is also a directory of ${asDirectory}.`);
  }
  if (totalBytes > BUNDLE_LIMITS.maxSourceBytes) {
    problems.push(
      `${totalBytes} bytes of source; a bundle has at most ${BUNDLE_LIMITS.maxSourceBytes}.`,
    );
  }

  const manifest = included.find((file) => file.path === 'feature.json');
  let feature: string | null = null;
  if (manifest === undefined || manifest.bytes === null) {
    problems.push('feature.json (the manifest template) is missing at the top of the directory.');
  } else {
    feature = featureId(manifest.bytes);
    if (feature === null) {
      problems.push('feature.json has no valid "id" (lower-case words joined by "-").');
    } else if (expectedFeature !== undefined && feature !== expectedFeature) {
      problems.push(`feature.json is for "${feature}", not "${expectedFeature}".`);
    }
  }

  if (problems.length > 0 || feature === null) return { ok: false, problems, skipped };
  return { ok: true, bundle: { protocol: 1, feature, files: encoded }, skipped, totalBytes };
}

function featureId(bytes: Uint8Array): string | null {
  try {
    const manifest: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof manifest !== 'object' || manifest === null || !('id' in manifest)) return null;
    const { id } = manifest;
    return typeof id === 'string' && id.length <= 64 && FEATURE_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Reads a `<input type="file" webkitdirectory>` selection into picked files. */
export async function readPicked(files: Iterable<File>): Promise<PickedFile[]> {
  return Promise.all(
    Array.from(files, async (file) => {
      const path = relativePath(file.webkitRelativePath || file.name);
      // Only source files within the size limit are read; the checks need just the others' size.
      const read = !isSkipped(path) && file.size <= BUNDLE_LIMITS.maxFileBytes;
      const bytes = read ? new Uint8Array(await file.arrayBuffer()) : null;
      return { path, size: file.size, bytes };
    }),
  );
}
