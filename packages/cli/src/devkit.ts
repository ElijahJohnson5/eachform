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

import { readFile, readdir, stat } from 'node:fs/promises';
import { join, normalize, relative, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { localPinsForKit } from './devkit-local.ts';
import {
  contained,
  inspectImageArchive,
  isRecord,
  readDevkitManifest,
  sha256File,
  verifyFixture,
} from './devkit-manifest.ts';
import type { ArchiveImage, DevkitManifest, KitPins } from './devkit-manifest.ts';
import { CliError, printable } from './errors.ts';
import { tarFiles } from './tar.ts';

export {
  DEVKIT_MANIFEST,
  contained,
  inspectImageArchive,
  readDevkitManifest,
  sha256File,
  verifyFixture,
} from './devkit-manifest.ts';
export type {
  ArchiveImage,
  DevkitManifest,
  KitFile,
  KitImage,
  KitPins,
} from './devkit-manifest.ts';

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
  const local = await localPinsForKit(kitDir, manifest);
  return { pins: local === undefined ? pins : { ...pins, local }, manifest };
}

// --- Verify a kit against an app's pins ---------------------------------------------------------

/** A kit whose pinned parts matched. */
export interface VerifiedKit {
  /** The kit directory. */
  readonly dir: string;
  readonly archive: string;
  readonly image: ArchiveImage;
  /** Package name → tarball path. */
  readonly sdk: ReadonlyMap<string, string>;
  /** Feature ID → bundle directory. */
  readonly fixtures: ReadonlyMap<string, string>;
}

const REFETCH =
  'The kit was changed or is a different one. Get the kit again from your Eachform provider; if you meant to switch to a new kit, review it and run `eachform dev trust`, then commit the project file (eachform.json, or the older eachform.dev.json).';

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
      `refusing the runtime image archive ${archive}: its sha256 is ${archiveDigest}, but the app pins ${pins.runtimeImage.archive}. Nothing was loaded into Docker. ${REFETCH}`,
      { code: 'EF0404' },
    );
  }
  const image = await inspectImageArchive(archive);
  if (image.configDigest !== pins.runtimeImage.id) {
    throw new CliError(
      `refusing the runtime image archive ${archive}: it holds image ${image.configDigest}, but the app pins ${pins.runtimeImage.id}. ${REFETCH}`,
      { code: 'EF0404' },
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
        `refusing ${path}: its sha256 is ${actual}, but the app pins ${digest} for ${name}. ${REFETCH}`,
        { code: 'EF0404' },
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
        `the dev settings use fixture ${id} but pin none for it; run \`eachform dev trust\``,
      );
    if (fixture === undefined) throw new CliError(`the kit has no fixture ${id}. ${REFETCH}`);
    const dir = contained(kitDir, fixture.bundle, `fixtures.${id}`);
    // oxlint-disable-next-line no-await-in-loop -- one or two fixtures
    const actual = await verifyFixture(dir, id);
    if (actual !== pinned) {
      throw new CliError(
        `refusing fixture ${id}: its manifest digest is ${actual}, but the app pins ${pinned}. ${REFETCH}`,
        { code: 'EF0404' },
      );
    }
    fixtures.set(id, dir);
  }
  return { dir: kitDir, archive, image, sdk, fixtures };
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
  const manifest = await readDevkitManifest(kit.dir);
  const source = `${manifest.source.gitSha.slice(0, 12)}${manifest.source.dirty ? ' with uncommitted changes' : ''}`;
  const tarballs = [...kit.sdk.values()].map((path) => relative(appDir, path)).join(' ');
  const reinstall = `Either the kit is stale (built from ${source}, older than your SDK): rebuild it from the Eachform checkout your SDK came from (mise run devkit:pack), then run eachform dev trust --kit <new kit>. Or node_modules is: install the SDK from the kit with npm install ${tarballs} (npm ci when package-lock.json already names the kit).`;
  for (const [name, tarball] of kit.sdk) {
    // oxlint-disable-next-line no-await-in-loop -- a few small tarballs
    const files = await tarFiles(gunzipSync(await readFile(tarball)), tarball);
    const installed = join(appDir, 'node_modules', ...name.split('/'));
    // oxlint-disable-next-line no-await-in-loop -- a few small tarballs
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
        { code: 'EF0404' },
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
