// A dev kit's manifest, runtime image archive and fixtures: their shapes, parsing and digests.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, normalize, sep } from 'node:path';

import { ProtocolError, digestJson, parseDocument } from '@eachform/protocol';
import type { Digest } from '@eachform/protocol';

import type { LocalPins } from './devkit-local.ts';
import { CliError, printable } from './errors.ts';
import { openTar } from './tar.ts';

export const DEVKIT_MANIFEST = 'eachform-devkit.json';

const DIGEST = /^sha256:[0-9a-f]{64}$/u;
const PACKAGE = /^@eachform\/[a-z][a-z0-9-]{0,62}$/u;
const FEATURE = /^[a-z][a-z0-9-]{0,62}$/u;

/** One kit file's checksum. */
export interface KitFile {
  readonly sha256: Digest;
  readonly bytes: number;
}

/** The runtime image as built into the kit. */
export interface KitImage {
  /** Image ID: the digest of the image config (identifies the layers by their diff IDs). */
  readonly id: Digest;
  /** The archive's top-level manifest digest (the image ID in a containerd image store). */
  readonly manifestDigest: Digest;
  /** `os/architecture[/variant]` from the image config. */
  readonly platform: string;
  /** The tag the archive carries (informational; never used to run it). */
  readonly tag: string;
  /** Base images of the Dockerfile, pinned by digest. */
  readonly baseImages: readonly string[];
}

/** `eachform-devkit.json`. Paths are relative to the kit directory. */
export interface DevkitManifest {
  readonly devkit: 1;
  readonly version: string;
  readonly source: { readonly gitSha: string; readonly dirty: boolean };
  readonly runtime: { readonly archive: string; readonly image: KitImage };
  /** Package name → tarball. */
  readonly sdk: Readonly<Record<string, string>>;
  /** Feature ID → bundle directory and manifest digest. */
  readonly fixtures: Readonly<
    Record<string, { readonly bundle: string; readonly manifestDigest: Digest }>
  >;
  readonly files: Readonly<Record<string, KitFile>>;
}

/** What an app trusts of a kit (`pins` in `eachform.dev.json`). */
export interface KitPins {
  /** Informational: the kit's version and source commit. */
  readonly kit: string;
  readonly runtimeImage: { readonly id: Digest; readonly archive: Digest };
  /** Package name → sha256 of its tarball. */
  readonly sdk: Readonly<Record<string, Digest>>;
  /** Feature ID → manifest digest. */
  readonly fixtures: Readonly<Record<string, Digest>>;
  /** The local stack (`eachform dev --local`), when the kit has one. */
  readonly local?: LocalPins;
}

// --- Small checks ------------------------------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(value: Record<string, unknown>, key: string, what: string): unknown {
  if (!Object.hasOwn(value, key)) throw new CliError(`${what}: ${key} is missing`);
  return value[key];
}

function stringField(value: Record<string, unknown>, key: string, what: string): string {
  const found = field(value, key, what);
  if (typeof found !== 'string' || found === '') {
    throw new CliError(`${what}: ${key} must be a non-empty string`);
  }
  return found;
}

function recordField(
  value: Record<string, unknown>,
  key: string,
  what: string,
): Record<string, unknown> {
  const found = field(value, key, what);
  if (!isRecord(found)) throw new CliError(`${what}: ${key} must be an object`);
  return found;
}

function isDigest(value: unknown): value is Digest {
  return typeof value === 'string' && DIGEST.test(value);
}

function digestOf(value: unknown, what: string): Digest {
  if (!isDigest(value)) throw new CliError(`${what} must be sha256:<64 lowercase hex>`);
  return value;
}

/** A path inside `root` named by an untrusted document; refuses absolute paths and `..`. */
export function contained(root: string, path: string, what: string): string {
  const normalized = normalize(path);
  if (
    path === '' ||
    isAbsolute(path) ||
    normalized === '..' ||
    normalized.startsWith(`..${sep}`) ||
    path.includes('\\') ||
    path.includes('\0')
  ) {
    throw new CliError(`${what}: ${printable(path, 200)} is not a relative path inside the kit`);
  }
  return join(root, normalized);
}

/** `sha256:<hex>` of a file, streamed. */
export async function sha256File(path: string): Promise<Digest> {
  const hash = createHash('sha256');
  try {
    for await (const chunk of createReadStream(path)) {
      if (chunk instanceof Uint8Array) hash.update(chunk);
    }
  } catch {
    throw new CliError(`cannot read ${path}`);
  }
  return `sha256:${hash.digest('hex')}`;
}

function sha256Bytes(bytes: Uint8Array): Digest {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

// --- The kit manifest --------------------------------------------------------------------------

/** Reads and shape-checks a kit's `eachform-devkit.json`. */
export async function readDevkitManifest(kitDir: string): Promise<DevkitManifest> {
  const path = join(kitDir, DEVKIT_MANIFEST);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new CliError(
      `no Eachform dev kit at ${kitDir} (cannot read ${DEVKIT_MANIFEST}). Get the kit from your Eachform provider and put it there, or set "kit" in eachform.dev.json`,
    );
  }
  const what = path;
  if (!isRecord(raw) || raw['devkit'] !== 1) {
    throw new CliError(`${what}: not an Eachform dev kit manifest (devkit: 1)`);
  }
  const source = recordField(raw, 'source', what);
  const runtime = recordField(raw, 'runtime', what);
  const image = recordField(runtime, 'image', `${what} runtime`);
  const baseImages = field(image, 'baseImages', `${what} runtime.image`);
  if (!Array.isArray(baseImages) || !baseImages.every((item) => typeof item === 'string')) {
    throw new CliError(`${what}: runtime.image.baseImages must be a list of strings`);
  }
  const sdk = recordField(raw, 'sdk', what);
  const fixtures = recordField(raw, 'fixtures', what);
  const files = recordField(raw, 'files', what);
  return {
    devkit: 1,
    version: stringField(raw, 'version', what),
    source: {
      gitSha: stringField(source, 'gitSha', `${what} source`),
      dirty: field(source, 'dirty', `${what} source`) === true,
    },
    runtime: {
      archive: stringField(runtime, 'archive', `${what} runtime`),
      image: {
        id: digestOf(image['id'], `${what}: runtime.image.id`),
        manifestDigest: digestOf(image['manifestDigest'], `${what}: runtime.image.manifestDigest`),
        platform: stringField(image, 'platform', `${what} runtime.image`),
        tag: stringField(image, 'tag', `${what} runtime.image`),
        baseImages: baseImages.filter((item): item is string => typeof item === 'string'),
      },
    },
    sdk: Object.fromEntries(
      Object.entries(sdk).map(([name, tarball]) => {
        if (!PACKAGE.test(name) || typeof tarball !== 'string') {
          throw new CliError(`${what}: sdk.${printable(name, 80)} must name an @eachform tarball`);
        }
        return [name, tarball];
      }),
    ),
    fixtures: Object.fromEntries(
      Object.entries(fixtures).map(([id, fixture]) => {
        if (!FEATURE.test(id) || !isRecord(fixture)) {
          throw new CliError(`${what}: fixtures.${printable(id, 80)} is invalid`);
        }
        return [
          id,
          {
            bundle: stringField(fixture, 'bundle', `${what} fixtures.${id}`),
            manifestDigest: digestOf(
              fixture['manifestDigest'],
              `${what}: fixtures.${id}.manifestDigest`,
            ),
          },
        ];
      }),
    ),
    files: Object.fromEntries(
      Object.entries(files).map(([file, entry]) => {
        if (!isRecord(entry) || typeof entry['bytes'] !== 'number') {
          throw new CliError(`${what}: files.${printable(file, 120)} is invalid`);
        }
        return [
          file,
          { sha256: digestOf(entry['sha256'], `${what}: files.${file}`), bytes: entry['bytes'] },
        ];
      }),
    ),
  };
}

// --- The runtime image archive -----------------------------------------------------------------

/** What `docker load` will create from an archive, read from the archive itself. */
export interface ArchiveImage {
  /** Image config digest: the image ID in Docker's classic image store. */
  readonly configDigest: Digest;
  /** Top-level manifest (or index) digest: the image ID in a containerd image store. */
  readonly manifestDigest: Digest;
  readonly platform: string;
  readonly tag: string | undefined;
}

function parseJsonBytes(bytes: Uint8Array, what: string): unknown {
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new CliError(`${what} is not valid JSON`);
  }
}

/**
 * Reads a `docker save` / buildx `type=docker` archive: its single image's config digest,
 * top-level manifest digest and platform. The config blob is checked against its digest.
 */
export async function inspectImageArchive(path: string): Promise<ArchiveImage> {
  const archive = await openTar(path);
  try {
    const member = (name: string) => archive.members.find((entry) => entry.name === name);
    const read = async (name: string, maxBytes: number): Promise<Uint8Array> => {
      const entry = member(name);
      if (entry === undefined) throw new CliError(`${path}: no ${name} (not an image archive)`);
      return archive.read(entry, maxBytes);
    };
    const manifest = parseJsonBytes(await read('manifest.json', 1 << 20), `${path} manifest.json`);
    const index = parseJsonBytes(await read('index.json', 1 << 20), `${path} index.json`);
    if (!Array.isArray(manifest) || manifest.length !== 1 || !isRecord(manifest[0])) {
      throw new CliError(`${path}: the archive must hold exactly one image`);
    }
    const configPath = manifest[0]['Config'];
    const configHex =
      typeof configPath === 'string'
        ? /^blobs\/sha256\/([0-9a-f]{64})$/u.exec(configPath)?.[1]
        : undefined;
    if (configHex === undefined) throw new CliError(`${path}: unexpected image config entry`);
    const configBytes = await read(`blobs/sha256/${configHex}`, 1 << 20);
    const configDigest: Digest = `sha256:${configHex}`;
    if (sha256Bytes(configBytes) !== configDigest) {
      throw new CliError(`${path}: the image config does not match its digest`);
    }
    const config = parseJsonBytes(configBytes, `${path} image config`);
    const manifests = isRecord(index) ? index['manifests'] : undefined;
    if (!Array.isArray(manifests) || manifests.length !== 1 || !isRecord(manifests[0])) {
      throw new CliError(`${path}: index.json must name exactly one image`);
    }
    const manifestDigest = digestOf(manifests[0]['digest'], `${path}: index.json digest`);
    const os = isRecord(config) ? config['os'] : undefined;
    const architecture = isRecord(config) ? config['architecture'] : undefined;
    const variant = isRecord(config) ? config['variant'] : undefined;
    if (typeof os !== 'string' || typeof architecture !== 'string') {
      throw new CliError(`${path}: the image config names no platform`);
    }
    const tags = manifest[0]['RepoTags'];
    const tag = Array.isArray(tags) && typeof tags[0] === 'string' ? tags[0] : undefined;
    return {
      configDigest,
      manifestDigest,
      platform: [os, architecture, ...(typeof variant === 'string' ? [variant] : [])].join('/'),
      tag,
    };
  } finally {
    await archive.close();
  }
}

// --- Fixtures ----------------------------------------------------------------------------------

/**
 * Checks a UI-only (Level 1) fixture bundle: a valid manifest whose ID is `id`, no logic,
 * storage, hooks or actions, and every UI file matching its manifest digest. Returns the
 * manifest digest.
 */
export async function verifyFixture(dir: string, id: string): Promise<Digest> {
  const path = join(dir, 'manifest.json');
  let manifest;
  try {
    manifest = parseDocument('feature-manifest', await readFile(path));
  } catch (error) {
    const detail =
      error instanceof ProtocolError ? `${error.stage}: ${error.message}` : 'unreadable';
    throw new CliError(
      `fixture ${id}: ${path} is not a valid feature manifest (${printable(detail, 300)})`,
    );
  }
  if (manifest.id !== id) throw new CliError(`fixture ${id}: its manifest names ${manifest.id}`);
  const extra =
    Object.keys(manifest.logic).length > 0 ||
    Object.keys(manifest.requires.hooks).length > 0 ||
    Object.keys(manifest.requires.actions).length > 0 ||
    Object.hasOwn(manifest, 'storage');
  if (extra) throw new CliError(`fixture ${id}: not a UI-only (Level 1) bundle`);
  for (const [slot, entry] of Object.entries(manifest.ui)) {
    if (entry === undefined) continue;
    const file = contained(dir, entry.path, `fixture ${id} ui.${slot}`);
    let tree: unknown;
    try {
      // oxlint-disable-next-line no-await-in-loop -- a handful of files
      tree = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new CliError(`fixture ${id}: cannot read ${entry.path} as JSON`);
    }
    if (digestJson(tree) !== entry.digest) {
      throw new CliError(`fixture ${id}: ${entry.path} does not match its manifest digest`);
    }
  }
  return digestJson(manifest);
}
