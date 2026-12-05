// `eachform dev --local`: the kit's local stack (pins, bundle and archive checks), the generated
// state and compose env, and the images against a fake Docker. The Console seeding is in
// dev-local-seed.test.ts.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseDevConfig } from './dev-config.ts';
import type { DevIo, ExecResult } from './dev-io.ts';
import {
  ensureLocalImages,
  localStack,
  projectName,
  readSecretFile,
  writeComposeEnv,
  writeSecretFile,
} from './dev-local-stack.ts';
import { checkArchive, verifyLocal } from './devkit-local.ts';
import { pinsForKit, readDevkitManifest, verifyInstalledSdk, verifyKit } from './devkit.ts';

// --- Builders -------------------------------------------------------------------------------------

function tarEntry(name: string, data: Uint8Array): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.write('        ', 148);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

function tar(entries: Record<string, string | Uint8Array>): Buffer {
  return Buffer.concat([
    ...Object.entries(entries).map(([name, data]) =>
      tarEntry(name, typeof data === 'string' ? Buffer.from(data) : data),
    ),
    Buffer.alloc(1024),
  ]);
}

const hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** A `docker save`-shaped archive of one image (`seed` makes the image distinct). */
function imageArchive(seed: string): { bytes: Buffer; id: string; manifest: string } {
  const config = JSON.stringify({ architecture: 'amd64', os: 'linux', config: { Env: [seed] } });
  const manifestBlob = JSON.stringify({
    schemaVersion: 2,
    config: { digest: `sha256:${hex(config)}` },
  });
  const bytes = tar({
    [`blobs/sha256/${hex(config)}`]: config,
    [`blobs/sha256/${hex(manifestBlob)}`]: manifestBlob,
    'index.json': JSON.stringify({
      schemaVersion: 2,
      manifests: [{ digest: `sha256:${hex(manifestBlob)}` }],
    }),
    'manifest.json': JSON.stringify([
      { Config: `blobs/sha256/${hex(config)}`, RepoTags: [`eachform-${seed}:test`], Layers: [] },
    ]),
  });
  return { bytes, id: `sha256:${hex(config)}`, manifest: `sha256:${hex(manifestBlob)}` };
}

const SDK = { '@eachform/protocol': 'eachform-protocol-0.0.0.tgz' };
const sdkFiles = (name: string): Record<string, string> => ({
  'package/package.json': JSON.stringify({ name, version: '0.0.0' }),
  'package/dist/index.js': `export const name = ${JSON.stringify(name)};\n`,
});

const LOCAL_FILES = {
  'local/compose.local.yml': 'services: {}\n',
  'local/postgres/init-databases.sh': '#!/bin/sh\n',
};

/** A kit with a runtime image, one SDK tarball and (unless `local` is false) a local stack. */
function makeKit(dir: string, local = true): Record<string, ReturnType<typeof imageArchive>> {
  const images = {
    runtime: imageArchive('runtime'),
    management: imageArchive('management'),
    buildWorker: imageArchive('build-worker'),
    toolchain: imageArchive('toolchain'),
  };
  const archives: Record<string, string> = {
    runtime: 'runtime/image.tar',
    management: 'images/management.tar',
    buildWorker: 'images/build-worker-service.tar',
    toolchain: 'images/build-worker-toolchain.tar',
  };
  mkdirSync(join(dir, 'runtime'), { recursive: true });
  mkdirSync(join(dir, 'images'), { recursive: true });
  mkdirSync(join(dir, 'sdk'), { recursive: true });
  mkdirSync(join(dir, 'local/postgres'), { recursive: true });
  const files: string[] = [archives['runtime'] ?? ''];
  writeFileSync(join(dir, 'runtime/image.tar'), images.runtime.bytes);
  for (const [name, file] of Object.entries(SDK)) {
    writeFileSync(join(dir, 'sdk', file), gzipSync(tar(sdkFiles(name))));
    files.push(`sdk/${file}`);
  }
  if (local) {
    for (const name of ['management', 'buildWorker', 'toolchain'] as const) {
      writeFileSync(join(dir, archives[name] ?? ''), images[name].bytes);
      files.push(archives[name] ?? '');
    }
    for (const [path, text] of Object.entries(LOCAL_FILES)) {
      writeFileSync(join(dir, path), text);
      files.push(path);
    }
  }
  const image = (name: keyof typeof images) => ({
    archive: archives[name],
    id: images[name].id,
    manifestDigest: images[name].manifest,
    platform: 'linux/amd64',
    tag: `eachform-${name}:test`,
  });
  writeFileSync(
    join(dir, 'eachform-devkit.json'),
    JSON.stringify({
      devkit: 1,
      version: '0.0.0',
      source: { gitSha: 'b'.repeat(40), dirty: false },
      runtime: { archive: archives['runtime'], image: { ...image('runtime'), baseImages: [] } },
      sdk: Object.fromEntries(Object.entries(SDK).map(([name, file]) => [name, `sdk/${file}`])),
      fixtures: {},
      files: Object.fromEntries(
        files.map((file) => {
          const bytes = readFileSync(join(dir, file));
          return [file, { sha256: `sha256:${hex(bytes)}`, bytes: bytes.length }];
        }),
      ),
      ...(local
        ? {
            local: {
              compose: 'local/compose.local.yml',
              images: {
                management: image('management'),
                buildWorker: image('buildWorker'),
                toolchain: image('toolchain'),
              },
            },
          }
        : {}),
    }),
  );
  return images;
}

let root: string;
let kitDir: string;
let app: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'eachform-dev-local-test-'));
  kitDir = join(root, 'kit');
  app = join(root, 'app');
  mkdirSync(app);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// --- The kit's local stack ------------------------------------------------------------------------

describe('dev kit local stack', () => {
  it('pins the local images and bundle on trust, and verifies them', async () => {
    const images = makeKit(kitDir);
    const { pins } = await pinsForKit(kitDir);
    expect(pins.local?.images.management).toEqual({
      id: images['management']?.id,
      manifest: images['management']?.manifest,
      archive: `sha256:${hex(readFileSync(join(kitDir, 'images/management.tar')))}`,
    });
    expect(pins.local?.images.runtime.id).toBe(images['runtime']?.id);
    // The pins survive the project file's parser.
    const parsed = parseDevConfig(
      JSON.stringify({
        kit: 'kit',
        config: 'x.json',
        fixtures: [],
        runtimePort: 7171,
        appOrigin: 'http://localhost:3000',
        pins,
      }),
    );
    expect(parsed.pins).toEqual(pins);
    const local = await verifyLocal(kitDir, await readDevkitManifest(kitDir), pins.local ?? fail());
    expect(local.compose).toBe(join(kitDir, 'local/compose.local.yml'));
    expect(local.composeDir).toBe(join(kitDir, 'local'));
  });

  it('refuses a changed compose bundle or a substituted archive (EF0404)', async () => {
    makeKit(kitDir);
    const { pins } = await pinsForKit(kitDir);
    const localPins = pins.local ?? fail();
    writeFileSync(join(kitDir, 'local/compose.local.yml'), 'services: { evil: {} }\n');
    await expect(
      verifyLocal(kitDir, await readDevkitManifest(kitDir), localPins),
    ).rejects.toMatchObject({
      code: 'EF0404',
    });
    writeFileSync(join(kitDir, 'images/management.tar'), imageArchive('other').bytes);
    await expect(
      checkArchive(
        'management',
        join(kitDir, 'images/management.tar'),
        localPins.images.management,
      ),
    ).rejects.toMatchObject({
      code: 'EF0404',
      message: expect.stringContaining('Nothing was loaded into Docker'),
    });
  });

  it('a kit without the local stack pins none, and --local says what to get (EF0405)', async () => {
    makeKit(kitDir, false);
    const { pins } = await pinsForKit(kitDir);
    expect(pins.local).toBeUndefined();
    const other = mkdtempSync(join(root, 'k2-'));
    makeKit(other);
    const withLocal = (await pinsForKit(other)).pins.local ?? fail();
    await expect(
      verifyLocal(kitDir, await readDevkitManifest(kitDir), withLocal),
    ).rejects.toMatchObject({
      code: 'EF0405',
    });
  });

  it('refuses a rebuilt kit with the old pins as stale (EF0404), naming the project file', async () => {
    makeKit(kitDir);
    const { pins } = await pinsForKit(kitDir);
    writeFileSync(
      join(kitDir, 'sdk', 'eachform-protocol-0.0.0.tgz'),
      gzipSync(tar({ ...sdkFiles('@eachform/protocol'), 'package/dist/new.js': '' })),
    );
    const error = await verifyKit(kitDir, pins, []).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'EF0404' });
    const message = error instanceof Error ? error.message : '';
    expect(message).toContain('but the app pins sha256:');
    expect(message).toContain('eachform dev trust');
    expect(message).toContain('eachform.json');
  });

  it('says precisely what to run when the installed SDK is not the kit one (EF0404)', async () => {
    makeKit(kitDir);
    const { pins } = await pinsForKit(kitDir);
    const kit = await verifyKit(kitDir, pins, []);
    mkdirSync(join(app, 'node_modules/@eachform/protocol/dist'), { recursive: true });
    writeFileSync(
      join(app, 'node_modules/@eachform/protocol/package.json'),
      JSON.stringify({ name: '@eachform/protocol', version: '0.0.0' }),
    );
    writeFileSync(
      join(app, 'node_modules/@eachform/protocol/dist/index.js'),
      'export const newer = 1;\n',
    );
    const error = await verifyInstalledSdk(app, kit).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'EF0404' });
    const message = error instanceof Error ? error.message : '';
    expect(message).toContain(`built from ${'b'.repeat(12)}`);
    expect(message).toContain('mise run devkit:pack');
    expect(message).toContain('eachform dev trust --kit');
    expect(message).toContain('npm install ../kit/sdk/eachform-protocol-0.0.0.tgz');
  });
});

function fail(): never {
  throw new Error('expected a value');
}

// --- State, compose env and images ----------------------------------------------------------------

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });

function fakeDocker(present: Set<string>) {
  const calls: string[][] = [];
  const out: string[] = [];
  const io: DevIo = {
    cwd: app,
    nodeVersion: '26.14.0',
    stdout: (line) => out.push(line),
    stderr: () => {},
    now: () => 0,
    sleep: () => Promise.resolve(),
    portInUse: () => Promise.resolve(false),
    getJson: () => Promise.resolve(undefined),
    exec: (command, args) => {
      calls.push([command, ...args]);
      const [first] = args;
      if (first === 'image') {
        const ref = args.at(-1) ?? '';
        return Promise.resolve(
          present.has(ref) ? ok(`${ref}\n`) : { code: 1, stdout: '', stderr: 'No such image' },
        );
      }
      if (first === 'load') {
        const archive = args.at(-1) ?? '';
        const loaded = imageArchiveIds.get(archive);
        if (loaded !== undefined) present.add(loaded);
        return Promise.resolve(ok());
      }
      if (first === 'tag') return Promise.resolve(ok());
      return Promise.resolve({ code: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` });
    },
  };
  return { io, calls, out };
}

const imageArchiveIds = new Map<string, string>();

/** The generated control-database password in a compose.env. */
const secret = (text: string): string =>
  /EACHFORM_LOCAL_CONTROL_DB_PASSWORD=(.*)/u.exec(text)?.[1] ?? '';

describe('local stack state', () => {
  it('generates the secrets once, writes compose.env 0600 and names the project per app', async () => {
    makeKit(kitDir);
    const { pins } = await pinsForKit(kitDir);
    const local = await verifyLocal(kitDir, await readDevkitManifest(kitDir), pins.local ?? fail());
    const stack = localStack(app, local, 7391, { EACHFORM_LOCAL_CONSOLE_PORT: '8799' });
    expect(stack.project).toBe(projectName(app));
    expect(stack.project).toMatch(/^eachform-local-[0-9a-f]{12}$/u);
    expect(stack.consolePort).toBe(8799);
    expect(statSync(stack.state).mode & 0o777).toBe(0o700);
    const settings = {
      images: { management: 'm:1', buildWorker: 'b:1', toolchain: 't:1', runtime: 'r:1' },
      runtimeKey: `dev:${'a'.repeat(64)}`,
      dockerGid: 999,
      dockerSocket: '/var/run/docker.sock',
    };
    writeComposeEnv(stack, settings);
    const first = readFileSync(stack.envFile, 'utf8');
    expect(statSync(stack.envFile).mode & 0o777).toBe(0o600);
    expect(first).toContain(`EACHFORM_LOCAL_STATE=${stack.state}`);
    expect(first).toContain('EACHFORM_LOCAL_CONSOLE_PORT=8799');
    expect(first).toContain('EACHFORM_LOCAL_ENVIRONMENT_ID=pending');
    expect(first).toMatch(/EACHFORM_LOCAL_APP_KEY=base64:[A-Za-z0-9+/=]{44}\n/u);
    writeComposeEnv(stack, { ...settings, environmentId: '01a2471b-fc79-7875-a56f-74a0b365ef5e' });
    const second = readFileSync(stack.envFile, 'utf8');
    expect(secret(second)).toBe(secret(first));
    expect(second).toContain('EACHFORM_LOCAL_ENVIRONMENT_ID=01a2471b-fc79-7875-a56f-74a0b365ef5e');
    expect(() => writeComposeEnv(stack, { ...settings, dockerSocket: '/tmp/x\nEVIL=1' })).toThrow(
      /unsafe/u,
    );
    expect(() => localStack(app, local, 7391, { EACHFORM_LOCAL_CONSOLE_PORT: '80' })).toThrow(
      /1024/u,
    );

    writeSecretFile(stack.state, 'cli-token', 'efm_u_x');
    expect(readSecretFile(stack.state, 'cli-token')).toBe('efm_u_x');
    expect(statSync(join(stack.state, 'cli-token')).mode & 0o777).toBe(0o600);
    writeSecretFile(stack.state, 'cli-token', '');
    expect(readSecretFile(stack.state, 'cli-token')).toBeUndefined();
  });

  it('loads only the images Docker lacks, after checking their archives, and tags each by ID', async () => {
    const images = makeKit(kitDir);
    const { pins } = await pinsForKit(kitDir);
    const localPins = pins.local ?? fail();
    const local = await verifyLocal(kitDir, await readDevkitManifest(kitDir), localPins);
    imageArchiveIds.set(local.images.management.path, images['management']?.manifest ?? '');
    const present = new Set([
      images['runtime']?.id ?? '',
      images['buildWorker']?.manifest ?? '',
      images['toolchain']?.id ?? '',
    ]);
    const docker = fakeDocker(present);
    const steps: string[] = [];
    const tags = await ensureLocalImages(docker.io, local, localPins, (label) => steps.push(label));
    const loads = docker.calls.filter((call) => call[1] === 'load');
    expect(loads).toEqual([['docker', 'load', '--quiet', '--input', local.images.management.path]]);
    expect(steps).toEqual(['loaded management image(s)']);
    expect(tags.management).toBe(
      `eachform-local/management:${(images['management']?.id ?? '').slice(7, 19)}`,
    );
    expect(docker.calls.filter((call) => call[1] === 'tag')).toHaveLength(4);

    // A substituted archive never reaches `docker load`.
    writeFileSync(local.images.management.path, imageArchive('evil').bytes);
    const again = fakeDocker(
      new Set([...present].filter((id) => id !== images['management']?.manifest)),
    );
    await expect(ensureLocalImages(again.io, local, localPins, () => {})).rejects.toMatchObject({
      code: 'EF0404',
    });
    expect(again.calls.some((call) => call[1] === 'load')).toBe(false);
  });
});
