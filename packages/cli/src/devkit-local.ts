/**
 * The local stack in a dev kit (`eachform dev --local`, ADR-0034): the compose bundle
 * (`local/compose.local.yml` and the scripts it mounts) and the image archives of management, the
 * build-worker daemon and the build toolchain. The runtime image is the kit's own
 * (`runtime.archive`).
 *
 * As for the rest of the kit, the manifest is not trusted on its own: `eachform dev trust`
 * records `pins.local` (each image's ID, manifest digest and archive sha256, and one digest over
 * the bundle's files) and `eachform dev --local` checks the kit against them before Docker sees
 * anything. An image Docker already has under a pinned digest is used without reading its archive
 * again (the digest is the content address); otherwise the archive's sha256 is checked, then the
 * image inside it, and only then is it loaded.
 */

import { readFile } from 'node:fs/promises';

import { digestJson } from '@eachform/protocol';
import type { Digest } from '@eachform/protocol';

import {
  DEVKIT_MANIFEST,
  contained,
  inspectImageArchive,
  isRecord,
  sha256File,
} from './devkit-manifest.ts';
import type { DevkitManifest } from './devkit-manifest.ts';
import { CliError, printable } from './errors.ts';

/** The images of the local stack, by role. `runtime` is the kit's runtime image. */
export const LOCAL_IMAGES = ['management', 'buildWorker', 'toolchain', 'runtime'] as const;
export type LocalImageName = (typeof LOCAL_IMAGES)[number];

/** Where the compose bundle lives in a kit; every file under it is part of the bundle digest. */
export const LOCAL_BUNDLE_DIR = 'local/';
export const LOCAL_COMPOSE = 'local/compose.local.yml';

/** One image of the local stack as the kit's manifest describes it. */
export interface KitLocalImage {
  readonly archive: string;
  /** Image config digest (the image ID in Docker's classic store). */
  readonly id: Digest;
  /** The archive's top-level manifest digest (the image ID in a containerd store). */
  readonly manifestDigest: Digest;
  readonly platform: string;
  readonly tag: string;
}

/** `local` in `eachform-devkit.json`. */
export interface KitLocal {
  readonly compose: string;
  readonly images: Readonly<Record<Exclude<LocalImageName, 'runtime'>, KitLocalImage>>;
}

/** What an app pins of one image. */
export interface LocalImagePin {
  readonly id: Digest;
  readonly manifest: Digest;
  readonly archive: Digest;
}

/** `pins.local` in `eachform.json`. */
export interface LocalPins {
  /** digestJson of `{ path: sha256 }` for every kit file under `local/`. */
  readonly bundle: Digest;
  readonly images: Readonly<Record<LocalImageName, LocalImagePin>>;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/u;

function isDigest(value: unknown): value is Digest {
  return typeof value === 'string' && DIGEST.test(value);
}

function digest(value: unknown, what: string): Digest {
  if (!isDigest(value)) throw new CliError(`${what} must be sha256:<64 lowercase hex>`);
  return value;
}

/** A record over the local images, from one function of the name. */
export function byImage<T>(of: (name: LocalImageName) => T): Record<LocalImageName, T> {
  return {
    management: of('management'),
    buildWorker: of('buildWorker'),
    toolchain: of('toolchain'),
    runtime: of('runtime'),
  };
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || value === '') throw new CliError(`${what} must be a string`);
  return value;
}

/** Reads `local` from a kit's manifest; undefined for a kit without the local stack. */
export async function readKitLocal(kitDir: string): Promise<KitLocal | undefined> {
  const path = `${kitDir}/${DEVKIT_MANIFEST}`;
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new CliError(`cannot read ${path}`);
  }
  const local = isRecord(raw) ? raw['local'] : undefined;
  if (local === undefined) return undefined;
  if (!isRecord(local) || !isRecord(local['images'])) {
    throw new CliError(`${path}: local must have compose and images`);
  }
  const images = local['images'];
  const image = (name: string): KitLocalImage => {
    const entry = images[name];
    const what = `${path}: local.images.${name}`;
    if (!isRecord(entry)) throw new CliError(`${what} is missing`);
    return {
      archive: text(entry['archive'], `${what}.archive`),
      id: digest(entry['id'], `${what}.id`),
      manifestDigest: digest(entry['manifestDigest'], `${what}.manifestDigest`),
      platform: text(entry['platform'], `${what}.platform`),
      tag: text(entry['tag'], `${what}.tag`),
    };
  };
  return {
    compose: text(local['compose'], `${path}: local.compose`),
    images: {
      management: image('management'),
      buildWorker: image('buildWorker'),
      toolchain: image('toolchain'),
    },
  };
}

/** The bundle digest: over the manifest's sha256 of every file under `local/`. */
export function bundleDigest(manifest: DevkitManifest): Digest {
  const files = Object.fromEntries(
    Object.entries(manifest.files)
      .filter(([path]) => path.startsWith(LOCAL_BUNDLE_DIR))
      .map(([path, file]) => [path, file.sha256]),
  );
  if (Object.keys(files).length === 0) throw new CliError('the kit lists no local/ files');
  return digestJson(files);
}

/** Every image of the local stack with its archive, from the kit (runtime included). */
export function kitImages(
  manifest: DevkitManifest,
  local: KitLocal,
): Readonly<Record<LocalImageName, KitLocalImage>> {
  const runtime = manifest.runtime.image;
  return {
    ...local.images,
    runtime: {
      archive: manifest.runtime.archive,
      id: runtime.id,
      manifestDigest: runtime.manifestDigest,
      platform: runtime.platform,
      tag: runtime.tag,
    },
  };
}

/**
 * The pins of a kit's local stack (`eachform dev trust`), after checking that each archive holds
 * the image the manifest names. File checksums were checked by `pinsForKit` already.
 */
export async function localPinsForKit(
  kitDir: string,
  manifest: DevkitManifest,
): Promise<LocalPins | undefined> {
  const local = await readKitLocal(kitDir);
  if (local === undefined) return undefined;
  if (manifest.files[local.compose] === undefined || !local.compose.startsWith(LOCAL_BUNDLE_DIR)) {
    throw new CliError(`the kit at ${kitDir}: ${local.compose} is not a listed local/ file`);
  }
  const images = kitImages(manifest, local);
  const pins = new Map<string, LocalImagePin>();
  await Promise.all(
    Object.entries(images).map(async ([name, image]) => {
      const file = manifest.files[image.archive];
      if (file === undefined) {
        throw new CliError(`the kit at ${kitDir}: ${image.archive} is not in files`);
      }
      const found = await inspectImageArchive(contained(kitDir, image.archive, `local ${name}`));
      if (found.configDigest !== image.id || found.manifestDigest !== image.manifestDigest) {
        throw new CliError(
          `the kit at ${kitDir}: ${image.archive} does not hold the ${name} image its manifest names`,
        );
      }
      pins.set(name, { id: image.id, manifest: image.manifestDigest, archive: file.sha256 });
    }),
  );
  return {
    bundle: bundleDigest(manifest),
    images: byImage((name) => {
      const pin = pins.get(name);
      if (pin === undefined) throw new CliError(`the kit at ${kitDir} has no ${name} image`);
      return pin;
    }),
  };
}

/** Parses `pins.local` from the project file (undefined when absent). */
export function parseLocalPins(value: unknown, what: string): LocalPins | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || !isRecord(value['images'])) {
    throw new CliError(`${what} must be an object with bundle and images`);
  }
  const images = value['images'];
  const image = (name: LocalImageName): LocalImagePin => {
    const entry = images[name];
    if (!isRecord(entry)) throw new CliError(`${what}.images.${name} is missing`);
    return {
      id: digest(entry['id'], `${what}.images.${name}.id`),
      manifest: digest(entry['manifest'], `${what}.images.${name}.manifest`),
      archive: digest(entry['archive'], `${what}.images.${name}.archive`),
    };
  };
  return { bundle: digest(value['bundle'], `${what}.bundle`), images: byImage(image) };
}

/** A kit's local stack, checked against the app's pins. */
export interface VerifiedLocal {
  /** The compose file and the directory its relative mounts resolve against. */
  readonly compose: string;
  readonly composeDir: string;
  readonly images: Readonly<Record<LocalImageName, KitLocalImage & { readonly path: string }>>;
}

const RETRUST =
  'Review the kit, then record its pins with `eachform dev trust` and commit eachform.json.';

/**
 * Checks the kit's compose bundle against `pins.bundle` (every file's sha256) and that the kit
 * still names the pinned images. Archives are checked later, only when an image must be loaded
 * ({@link checkArchive}).
 */
export async function verifyLocal(
  kitDir: string,
  manifest: DevkitManifest,
  pins: LocalPins,
): Promise<VerifiedLocal> {
  const local = await readKitLocal(kitDir);
  if (local === undefined) {
    throw new CliError(`the dev kit at ${kitDir} has no local stack`, {
      code: 'EF0405',
    });
  }
  const bundle = bundleDigest(manifest);
  if (bundle !== pins.bundle) {
    throw new CliError(
      `the kit's local stack files (${bundle}) are not the ones pinned (${pins.bundle}). ${RETRUST}`,
      { code: 'EF0404' },
    );
  }
  const problems: string[] = [];
  await Promise.all(
    Object.keys(manifest.files)
      .filter((path) => path.startsWith(LOCAL_BUNDLE_DIR))
      .map(async (path) => {
        const actual = await sha256File(contained(kitDir, path, 'files'));
        if (actual !== manifest.files[path]?.sha256) problems.push(`${path}: sha256 ${actual}`);
      }),
  );
  if (problems.length > 0) {
    throw new CliError(
      `refusing the kit's local stack: files changed since it was built (${printable(problems.join(', '), 300)}). ${RETRUST}`,
      { code: 'EF0404' },
    );
  }
  const images = kitImages(manifest, local);
  const checked = byImage((name) => {
    const image = images[name];
    const pin = pins.images[name];
    if (image.id !== pin.id || image.manifestDigest !== pin.manifest) {
      throw new CliError(
        `the kit's ${name} image ${image.id} is not the pinned ${pin.id}. ${RETRUST}`,
        { code: 'EF0404' },
      );
    }
    return { ...image, path: contained(kitDir, image.archive, `local ${name}`) };
  });
  return {
    compose: contained(kitDir, local.compose, 'local.compose'),
    composeDir: contained(kitDir, LOCAL_BUNDLE_DIR.slice(0, -1), 'local'),
    images: checked,
  };
}

/** Checks an image archive against its pin before it is loaded. */
export async function checkArchive(
  name: LocalImageName,
  path: string,
  pin: LocalImagePin,
): Promise<void> {
  const actual = await sha256File(path);
  if (actual !== pin.archive) {
    throw new CliError(
      `refusing the ${name} image archive ${path}: its sha256 is ${actual}, but eachform.json pins ${pin.archive}. Nothing was loaded into Docker. ${RETRUST}`,
      { code: 'EF0404' },
    );
  }
  const image = await inspectImageArchive(path);
  if (image.configDigest !== pin.id || image.manifestDigest !== pin.manifest) {
    throw new CliError(
      `refusing the ${name} image archive ${path}: it holds ${image.configDigest}, not the pinned ${pin.id}. ${RETRUST}`,
      { code: 'EF0404' },
    );
  }
}
