// Provider side of local development (`mise run devkit:pack`, docs/phase0/m2-slice2-onboarding.md):
// builds the Eachform dev kit a developer needs to run the runtime next to their app without a
// Rust toolchain or this repository.
//
//   target/eachform-devkit/
//     eachform-devkit.json                    version, git SHA, image ID, platform, base images,
//                                             and the sha256 of every file below
//     runtime/eachform-runtime-image.tar      the runtime image (infra/runtime/Dockerfile) as a
//                                             docker-loadable archive
//     sdk/eachform-{protocol,server,react,authoring,cli}-0.0.0.tgz
//     fixtures/inspection-panel-demo/         the verified UI-only demo bundle
//     local/compose.local.yml, local/…        the local stack's compose bundle (`eachform dev --local`)
//     images/{management,build-worker-service,build-worker-toolchain}.tar
//                                             the local stack's images (ADR-0034)
//
// The images are built with `docker buildx` straight to an archive (`--output type=docker,dest=`,
// the same format as `docker save`), with SOURCE_DATE_EPOCH=0, no provenance attestation and
// rewritten layer timestamps, like the build-worker image. It is not loaded into the local Docker.
//
// Environment: EACHFORM_DEVKIT_OUT (default target/eachform-devkit), EACHFORM_DEVKIT_LOCAL=0 (leave
// the local stack out), CARGO_BUILD_JOBS (rustc jobs inside Docker, default 4).
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import {
  DEVKIT_MANIFEST,
  inspectImageArchive,
  sha256File,
  verifyFixture,
} from '../packages/cli/src/devkit.ts';
import type { DevkitManifest, KitFile } from '../packages/cli/src/devkit.ts';
import {
  RUNTIME_IMAGE,
  baseImagesOf,
  buildImageArchive,
  packLocalStack,
} from './lib/devkit-images.ts';
import { SDK_PACKAGES, filesUnder, packSdks, repo } from './lib/sdk-pack.ts';

export const DEFAULT_KIT = join(repo, 'target/eachform-devkit');
const ARCHIVE = RUNTIME_IMAGE.archive;
const FIXTURES = {
  'inspection-panel-demo': 'infra/runtime/example/features/inspection-panel-demo',
};
const VERSION = '0.0.0';

export interface PackResult {
  readonly dir: string;
  readonly manifest: DevkitManifest;
  readonly phases: readonly { readonly phase: string; readonly ms: number }[];
}

function git(args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd: repo, encoding: 'utf8' }).trim();
}

/** Builds the kit into `out` (replacing it). */
export async function packDevkit(
  out: string = DEFAULT_KIT,
  log: (line: string) => void = console.log,
  options: { readonly local?: boolean } = { local: process.env['EACHFORM_DEVKIT_LOCAL'] !== '0' },
): Promise<PackResult> {
  const phases: { phase: string; ms: number }[] = [];
  const timed = async <T>(phase: string, body: () => Promise<T> | T): Promise<T> => {
    const started = performance.now();
    log(`--- devkit: ${phase}`);
    const result = await body();
    phases.push({ phase, ms: Math.round(performance.now() - started) });
    return result;
  };
  const staging = `${out}.tmp-${randomBytes(4).toString('hex')}`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(join(staging, 'runtime'), { recursive: true });
  try {
    const gitSha = git(['rev-parse', 'HEAD']);
    const dirty = git(['status', '--porcelain', '--untracked-files=no']) !== '';
    const tag = `eachform-runtime:devkit-${gitSha.slice(0, 12)}`;

    await timed('runtime image (docker buildx, Rust compiled inside Docker)', () =>
      buildImageArchive(staging, RUNTIME_IMAGE, `devkit-${gitSha.slice(0, 12)}`),
    );
    const local = options.local
      ? await timed(
          'local stack: compose bundle, management, build-worker and toolchain images',
          () => packLocalStack(staging, `devkit-${gitSha.slice(0, 12)}`),
        )
      : undefined;
    await timed('SDK build, pack and tarball checks', () => packSdks(join(staging, 'sdk'), log));
    const fixtures = await timed('fixtures (verified)', async () =>
      Object.fromEntries(
        await Promise.all(
          Object.entries(FIXTURES).map(async ([id, source]) => {
            const bundle = `fixtures/${id}`;
            await cp(join(repo, source), join(staging, bundle), { recursive: true });
            return [
              id,
              { bundle, manifestDigest: await verifyFixture(join(staging, bundle), id) },
            ] as const;
          }),
        ),
      ),
    );
    const manifest = await timed('manifest (sha256 of every file)', async () => {
      const image = await inspectImageArchive(join(staging, ARCHIVE));
      const files: Record<string, KitFile> = {};
      const paths = (await filesUnder(staging))
        .map((file) => relative(staging, file).split(sep).join('/'))
        .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const sums = await Promise.all(
        paths.map(async (path) => ({
          sha256: await sha256File(join(staging, path)),
          bytes: (await stat(join(staging, path))).size,
        })),
      );
      for (const [i, path] of paths.entries()) {
        const sum = sums[i];
        if (sum !== undefined) files[path] = sum;
      }
      const kit: DevkitManifest = {
        devkit: 1,
        version: VERSION,
        source: { gitSha, dirty },
        runtime: {
          archive: ARCHIVE,
          image: {
            id: image.configDigest,
            manifestDigest: image.manifestDigest,
            platform: image.platform,
            tag,
            baseImages: await baseImagesOf(['infra/runtime/Dockerfile']),
          },
        },
        sdk: Object.fromEntries(SDK_PACKAGES.map(({ name, tarball }) => [name, `sdk/${tarball}`])),
        fixtures,
        files,
      };
      if (local !== undefined) {
        Object.assign(kit, { local });
      }
      await writeFile(join(staging, DEVKIT_MANIFEST), `${JSON.stringify(kit, null, 2)}\n`);
      return kit;
    });
    await mkdir(dirname(out), { recursive: true });
    await rm(out, { recursive: true, force: true });
    await rename(staging, out);
    log(`dev kit: ${out}`);
    log(
      `  runtime image ${manifest.runtime.image.id} (${manifest.runtime.image.platform}), archive ${manifest.files[ARCHIVE]?.sha256 ?? ''}`,
    );
    log(`  source ${gitSha}${dirty ? ' (uncommitted changes)' : ''}`);
    return { dir: out, manifest, phases };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  const started = performance.now();
  const result = await packDevkit(process.env['EACHFORM_DEVKIT_OUT'] || DEFAULT_KIT);
  console.log(
    JSON.stringify({
      devkit: result.dir,
      totalMs: Math.round(performance.now() - started),
      phases: result.phases,
    }),
  );
}
