/**
 * The Eachform dev kit: the controlled local distribution a provider hands to a developer
 * (`mise run devkit:pack` in the Eachform repository). It holds the runtime container image as a
 * `docker save` archive, the SDK tarballs, verified UI-only demo fixtures and a manifest
 * (`eachform-devkit.json`) with every file's sha256.
 *
 * The kit's manifest is not trusted on its own. An app pins what it trusts in `eachform.dev.json`
 * (`eachform dev trust` records the pins once per kit; the developer commits them) and
 * `eachform dev up` checks the kit against those pins before it loads or runs anything:
 *
 * - the image archive's sha256, then the image config digest inside it (the image ID);
 * - every SDK tarball's sha256, and that `node_modules` holds exactly those tarballs' files;
 * - every fixture's manifest digest, and each UI file against its manifest digest.
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { isAbsolute, join, normalize, relative, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { ProtocolError, digestJson, parseDocument } from '@eachform/protocol';
import type { Digest } from '@eachform/protocol';

import { CliError, printable } from './errors.ts';
import { openTar, tarFiles } from './tar.ts';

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
}

// --- Small checks ------------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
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

// --- Trust: compute pins from a kit ------------------------------------------------------------

/**
 * Checks a kit against its own manifest (every listed file's size and sha256, the image archive,
 * the fixtures) and returns the pins an app records for it. This is the review step of a new kit:
 * it catches a damaged or inconsistent kit, not a substituted one; the pins catch that later.
 */
export async function pinsForKit(
  kitDir: string,
): Promise<{ pins: KitPins; manifest: DevkitManifest }> {
  const manifest = await readDevkitManifest(kitDir);
  const problems: string[] = [];
  await Promise.all(
    Object.entries(manifest.files).map(async ([file, expected]) => {
      const path = contained(kitDir, file, 'files');
      const found = await stat(path).catch(() => undefined);
      if (found === undefined || !found.isFile()) {
        problems.push(`${file}: missing`);
        return;
      }
      const actual = await sha256File(path);
      if (found.size !== expected.bytes || actual !== expected.sha256) {
        problems.push(
          `${file}: sha256 ${actual} (${found.size} bytes), manifest says ${expected.sha256} (${expected.bytes} bytes)`,
        );
      }
    }),
  );
  const listed = (path: string, what: string): void => {
    if (!Object.hasOwn(manifest.files, path)) problems.push(`${what} ${path} is not in files`);
  };
  listed(manifest.runtime.archive, 'runtime archive');
  for (const tarball of Object.values(manifest.sdk)) listed(tarball, 'SDK tarball');
  if (problems.length > 0) {
    throw new CliError(
      `the kit at ${kitDir} is damaged or incomplete:\n  ${problems.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join('\n  ')}`,
    );
  }
  const archive = contained(kitDir, manifest.runtime.archive, 'runtime.archive');
  const image = await inspectImageArchive(archive);
  if (
    image.configDigest !== manifest.runtime.image.id ||
    image.manifestDigest !== manifest.runtime.image.manifestDigest
  ) {
    throw new CliError(
      `the kit at ${kitDir}: the image archive does not hold the image its manifest names`,
    );
  }
  const fixtures = Object.fromEntries(
    await Promise.all(
      Object.entries(manifest.fixtures).map(async ([id, fixture]) => {
        const digest = await verifyFixture(contained(kitDir, fixture.bundle, `fixtures.${id}`), id);
        if (digest !== fixture.manifestDigest) {
          throw new CliError(
            `the kit at ${kitDir}: fixture ${id} does not match its manifest digest`,
          );
        }
        return [id, digest] as const;
      }),
    ),
  );
  const sdk = Object.fromEntries(
    Object.entries(manifest.sdk).map(([name, tarball]) => {
      const file = manifest.files[tarball];
      if (file === undefined)
        throw new CliError(`the kit at ${kitDir}: ${tarball} is not in files`);
      return [name, file.sha256] as const;
    }),
  );
  const pins: KitPins = {
    kit: `${manifest.version} (${manifest.source.gitSha.slice(0, 12)}${manifest.source.dirty ? ', uncommitted changes' : ''})`,
    runtimeImage: {
      id: image.configDigest,
      archive: manifest.files[manifest.runtime.archive]?.sha256 ?? image.configDigest,
    },
    sdk,
    fixtures,
  };
  return { pins, manifest };
}

// --- Verify a kit against an app's pins ---------------------------------------------------------

/** A kit whose pinned parts matched. */
export interface VerifiedKit {
  readonly archive: string;
  readonly image: ArchiveImage;
  /** Package name → tarball path. */
  readonly sdk: ReadonlyMap<string, string>;
  /** Feature ID → bundle directory. */
  readonly fixtures: ReadonlyMap<string, string>;
}

const REFETCH =
  'The kit was changed or is a different one. Get the kit again from your Eachform provider; if you meant to switch to a new kit, review it and run `eachform dev trust`, then commit eachform.dev.json.';

/**
 * Checks a kit against an app's pins, in the order that keeps untrusted bytes away from Docker:
 * the image archive's checksum first, then the image inside it, the SDK tarballs and the
 * fixtures `wanted` (feature IDs). Refuses on the first mismatch.
 */
export async function verifyKit(
  kitDir: string,
  pins: KitPins,
  wanted: readonly string[],
): Promise<VerifiedKit> {
  const manifest = await readDevkitManifest(kitDir);
  const archive = contained(kitDir, manifest.runtime.archive, 'runtime.archive');
  const archiveDigest = await sha256File(archive);
  if (archiveDigest !== pins.runtimeImage.archive) {
    throw new CliError(
      `refusing the runtime image archive ${archive}: its sha256 is ${archiveDigest}, but eachform.dev.json pins ${pins.runtimeImage.archive}. Nothing was loaded into Docker. ${REFETCH}`,
    );
  }
  const image = await inspectImageArchive(archive);
  if (image.configDigest !== pins.runtimeImage.id) {
    throw new CliError(
      `refusing the runtime image archive ${archive}: it holds image ${image.configDigest}, but eachform.dev.json pins ${pins.runtimeImage.id}. ${REFETCH}`,
    );
  }
  const sdk = new Map<string, string>();
  for (const [name, digest] of Object.entries(pins.sdk)) {
    const tarball = manifest.sdk[name];
    if (tarball === undefined) throw new CliError(`the kit has no ${name} tarball. ${REFETCH}`);
    const path = contained(kitDir, tarball, `sdk.${name}`);
    // oxlint-disable-next-line no-await-in-loop -- four small files
    const actual = await sha256File(path);
    if (actual !== digest) {
      throw new CliError(
        `refusing ${path}: its sha256 is ${actual}, but eachform.dev.json pins ${digest} for ${name}. ${REFETCH}`,
      );
    }
    sdk.set(name, path);
  }
  const fixtures = new Map<string, string>();
  for (const id of wanted) {
    const pinned = pins.fixtures[id];
    const fixture = manifest.fixtures[id];
    if (pinned === undefined)
      throw new CliError(
        `eachform.dev.json uses fixture ${id} but pins none for it; run \`eachform dev trust\``,
      );
    if (fixture === undefined) throw new CliError(`the kit has no fixture ${id}. ${REFETCH}`);
    const dir = contained(kitDir, fixture.bundle, `fixtures.${id}`);
    // oxlint-disable-next-line no-await-in-loop -- one or two fixtures
    const actual = await verifyFixture(dir, id);
    if (actual !== pinned) {
      throw new CliError(
        `refusing fixture ${id}: its manifest digest is ${actual}, but eachform.dev.json pins ${pinned}. ${REFETCH}`,
      );
    }
    fixtures.set(id, dir);
  }
  return { archive, image, sdk, fixtures };
}

// --- Installed SDK packages ---------------------------------------------------------------------

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'));
}

/**
 * Checks that `node_modules/<name>` holds exactly the files of each pinned tarball, and that
 * `package-lock.json` (when there is one) resolves every `@eachform/*` package from the kit and
 * nowhere else. npm records an `integrity` for a `file:` tarball but does not check it on
 * install, so this is the check.
 */
export async function verifyInstalledSdk(appDir: string, kit: VerifiedKit): Promise<void> {
  const reinstall =
    'Reinstall the SDK from the pinned kit: npm ci (or delete node_modules and run npm install).';
  for (const [name, tarball] of kit.sdk) {
    // oxlint-disable-next-line no-await-in-loop -- four small tarballs
    const files = await tarFiles(gunzipSync(await readFile(tarball)), tarball);
    const installed = join(appDir, 'node_modules', ...name.split('/'));
    // oxlint-disable-next-line no-await-in-loop -- four small tarballs
    const present = await filesUnder(installed).catch(() => undefined);
    if (present === undefined)
      throw new CliError(`${name} is not installed in ${appDir}/node_modules. Run npm install.`);
    const expected = new Set(
      [...files.keys()]
        .filter((file) => file.startsWith('package/'))
        .map((file) => file.slice('package/'.length)),
    );
    const differs = [
      ...[...expected].filter((file) => !present.includes(file)),
      ...present.filter((file) => !expected.has(file)),
    ];
    for (const file of expected) {
      if (differs.length > 0) break;
      // oxlint-disable-next-line no-await-in-loop -- stops at the first difference
      const bytes = await readFile(join(installed, file)).catch(() => undefined);
      const want = files.get(`package/${file}`);
      if (bytes === undefined || want === undefined || !Buffer.from(want).equals(bytes))
        differs.push(file);
    }
    if (differs.length > 0) {
      throw new CliError(
        `node_modules/${name} is not the pinned kit tarball (${printable(differs.slice(0, 3).join(', '), 200)} differ). ${reinstall}`,
      );
    }
  }
  let lock: unknown;
  try {
    lock = JSON.parse(await readFile(join(appDir, 'package-lock.json'), 'utf8'));
  } catch {
    return;
  }
  const packages = isRecord(lock) && isRecord(lock['packages']) ? lock['packages'] : {};
  const kitTarballs = new Map([...kit.sdk].map(([name, path]) => [name, normalize(path)]));
  for (const [key, entry] of Object.entries(packages)) {
    const match = /(?:^|\/)node_modules\/(@eachform\/[^/]+)$/u.exec(key);
    if (match?.[1] === undefined) continue;
    const name = match[1];
    const resolved =
      isRecord(entry) && typeof entry['resolved'] === 'string' ? entry['resolved'] : '';
    const path = resolved.startsWith('file:')
      ? normalize(join(appDir, resolved.slice('file:'.length)))
      : undefined;
    if (key !== `node_modules/${name}` || path === undefined || path !== kitTarballs.get(name)) {
      throw new CliError(
        `package-lock.json installs ${name} at ${key} from ${printable(resolved || 'an unknown source', 200)}, not from the pinned kit tarball. Every @eachform package must come from the kit: list it in package.json as file:<kit>/sdk/… with an "overrides" entry, then npm install.`,
      );
    }
  }
}
