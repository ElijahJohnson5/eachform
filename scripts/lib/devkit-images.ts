// Image archives and the local-stack bundle of the dev kit (`scripts/devkit-pack.ts`, ADR-0034).
//
// Every image is built with `docker buildx` straight to a docker-loadable archive
// (`--output type=docker,dest=`), with SOURCE_DATE_EPOCH=0, no provenance attestation and
// rewritten layer timestamps (as the build-worker image), and is not loaded into the local
// Docker. Rust compiles inside Docker with CARGO_BUILD_JOBS parallel jobs (default 4: the machine
// that builds a kit is often shared).
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { KitLocal, KitLocalImage } from '../../packages/cli/src/devkit-local.ts';
import { inspectImageArchive } from '../../packages/cli/src/devkit.ts';
import { repo } from './sdk-pack.ts';

/** One image of the kit: its Dockerfile and target, and where its archive goes. */
interface ImageSpec {
  readonly dockerfile: string;
  readonly target?: string;
  readonly archive: string;
  readonly name: string;
  /** Pinned to linux/amd64 (the toolchain's downloads are amd64 only). */
  readonly platform?: string;
}

export const RUNTIME_IMAGE: ImageSpec = {
  dockerfile: 'infra/runtime/Dockerfile',
  archive: 'runtime/eachform-runtime-image.tar',
  name: 'eachform-runtime',
};

const LOCAL_IMAGES = {
  management: {
    dockerfile: 'infra/management/Dockerfile',
    target: 'management',
    archive: 'images/management.tar',
    name: 'eachform-management',
  },
  buildWorker: {
    dockerfile: 'infra/management/Dockerfile',
    target: 'build-worker-service',
    archive: 'images/build-worker-service.tar',
    name: 'eachform-build-worker-service',
  },
  toolchain: {
    dockerfile: 'infra/build-worker/Dockerfile',
    archive: 'images/build-worker-toolchain.tar',
    name: 'eachform-build-worker',
    platform: 'linux/amd64',
  },
} as const satisfies Record<string, ImageSpec>;

/** The compose bundle: kit path → repository path. */
const LOCAL_BUNDLE = {
  'local/compose.local.yml': 'infra/compose.local.yml',
  'local/postgres/init-databases.sh': 'infra/postgres/init-databases.sh',
  'local/postgres/pg_hba.conf': 'infra/postgres/pg_hba.conf',
  'local/tls/dev-pki.sh': 'infra/tls/dev-pki.sh',
  'local/seaweedfs/start.sh': 'infra/seaweedfs/start.sh',
} as const;

const jobs = (): string => process.env['CARGO_BUILD_JOBS'] || '4';

/** Builds one image into `<staging>/<archive>`; returns what the archive holds. */
export async function buildImageArchive(
  staging: string,
  spec: ImageSpec,
  tag: string,
): Promise<KitLocalImage> {
  const dest = join(staging, spec.archive);
  await mkdir(dirname(dest), { recursive: true });
  execFileSync(
    'docker',
    [
      'buildx',
      'build',
      '--provenance=false',
      ...(spec.platform === undefined ? [] : ['--platform', spec.platform]),
      '--build-arg',
      `CARGO_BUILD_JOBS=${jobs()}`,
      '-f',
      spec.dockerfile,
      ...(spec.target === undefined ? [] : ['--target', spec.target]),
      '--output',
      `type=docker,name=${spec.name}:${tag},dest=${dest},rewrite-timestamp=true`,
      '.',
    ],
    {
      cwd: repo,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, SOURCE_DATE_EPOCH: '0' },
    },
  );
  const image = await inspectImageArchive(dest);
  return {
    archive: spec.archive,
    id: image.configDigest,
    manifestDigest: image.manifestDigest,
    platform: image.platform,
    tag: `${spec.name}:${tag}`,
  };
}

/**
 * The local stack: the compose bundle copied under `local/`, and the management, build-worker
 * daemon and build-toolchain images, built one at a time (the Rust ones share one build stage).
 */
export async function packLocalStack(staging: string, tag: string): Promise<KitLocal> {
  for (const [to, from] of Object.entries(LOCAL_BUNDLE)) {
    // oxlint-disable-next-line no-await-in-loop -- five small files
    await mkdir(dirname(join(staging, to)), { recursive: true });
    // oxlint-disable-next-line no-await-in-loop -- five small files
    await cp(join(repo, from), join(staging, to));
  }
  const management = await buildImageArchive(staging, LOCAL_IMAGES.management, tag);
  const buildWorker = await buildImageArchive(staging, LOCAL_IMAGES.buildWorker, tag);
  const toolchain = await buildImageArchive(staging, LOCAL_IMAGES.toolchain, tag);
  return { compose: 'local/compose.local.yml', images: { management, buildWorker, toolchain } };
}

/** `FROM image@sha256:…` lines of the Dockerfiles that make the kit's images. */
export async function baseImagesOf(dockerfiles: readonly string[]): Promise<string[]> {
  const found = new Set<string>();
  for (const file of dockerfiles) {
    // oxlint-disable-next-line no-await-in-loop -- a few files
    const text = await readFile(join(repo, file), 'utf8');
    for (const match of text.matchAll(/^FROM\s+(\S+@sha256:[0-9a-f]{64})/gm)) {
      if (match[1] !== undefined) found.add(match[1]);
    }
  }
  return [...found];
}
