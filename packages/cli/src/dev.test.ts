// `eachform dev`: the dev kit checks (pins, image archive, SDK tarballs, fixtures), the runtime
// config assembly and pinning, the per-checkout key and env files, and `dev up` / `dev down`
// against a fake Docker.
import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { digestJson } from '@eachform/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { run } from './cli.ts';
import { parseDevConfig, readDevConfig } from './dev-config.ts';
import {
  assembleRuntimeConfig,
  checkNode,
  containerName,
  devDown,
  devTrust,
  devUp,
  ensureKey,
  writeDevEnv,
} from './dev.ts';
import type { DevIo, ExecResult } from './dev.ts';
import {
  inspectImageArchive,
  pinsForKit,
  sha256File,
  verifyInstalledSdk,
  verifyKit,
} from './devkit.ts';
import type { KitPins } from './devkit.ts';
import { pinLocalConfig } from './local-config.ts';

const example = fileURLToPath(new URL('../../../infra/runtime/example/', import.meta.url));
const FIXTURE = 'inspection-panel-demo';

// --- Builders: tar, image archive, SDK tarball, kit, app ----------------------------------------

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

/** A `docker save`-shaped archive of one image. */
function imageArchive(arch = 'amd64'): { bytes: Buffer; config: string; manifest: string } {
  const config = JSON.stringify({ architecture: arch, os: 'linux', config: {} });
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
      { Config: `blobs/sha256/${hex(config)}`, RepoTags: ['eachform-runtime:test'], Layers: [] },
    ]),
  });
  return { bytes, config: `sha256:${hex(config)}`, manifest: `sha256:${hex(manifestBlob)}` };
}

const SDK = {
  '@eachform/protocol': 'eachform-protocol-0.0.0.tgz',
  '@eachform/cli': 'eachform-cli-0.0.0.tgz',
};

function sdkFiles(name: string): Record<string, string> {
  return {
    'package/package.json': JSON.stringify({ name, version: '0.0.0' }),
    'package/dist/index.js': `export const name = ${JSON.stringify(name)};\n`,
  };
}

/** A kit directory with a manifest whose checksums match. */
function makeKit(dir: string, arch = 'amd64'): { config: string; manifest: string } {
  mkdirSync(join(dir, 'runtime'), { recursive: true });
  mkdirSync(join(dir, 'sdk'), { recursive: true });
  const image = imageArchive(arch);
  writeFileSync(join(dir, 'runtime/image.tar'), image.bytes);
  for (const [name, file] of Object.entries(SDK)) {
    writeFileSync(join(dir, 'sdk', file), gzipSync(tar(sdkFiles(name))));
  }
  cpSync(join(example, 'features', FIXTURE), join(dir, 'fixtures', FIXTURE), { recursive: true });
  const files = [
    'runtime/image.tar',
    ...Object.values(SDK).map((file) => `sdk/${file}`),
    `fixtures/${FIXTURE}/manifest.json`,
    `fixtures/${FIXTURE}/ui/inspection-panel.json`,
  ];
  const manifestDigest = digestJson(
    JSON.parse(readFileSync(join(dir, 'fixtures', FIXTURE, 'manifest.json'), 'utf8')),
  );
  writeFileSync(
    join(dir, 'eachform-devkit.json'),
    JSON.stringify({
      devkit: 1,
      version: '0.0.0',
      source: { gitSha: 'a'.repeat(40), dirty: false },
      runtime: {
        archive: 'runtime/image.tar',
        image: {
          id: image.config,
          manifestDigest: image.manifest,
          platform: `linux/${arch}`,
          tag: 'eachform-runtime:test',
          baseImages: [],
        },
      },
      sdk: Object.fromEntries(Object.entries(SDK).map(([name, file]) => [name, `sdk/${file}`])),
      fixtures: { [FIXTURE]: { bundle: `fixtures/${FIXTURE}`, manifestDigest } },
      files: Object.fromEntries(
        files.map((file) => {
          const bytes = readFileSync(join(dir, file));
          return [file, { sha256: `sha256:${hex(bytes)}`, bytes: bytes.length }];
        }),
      ),
    }),
  );
  return image;
}

/** An app with eachform.dev.json, eachform.local.json and the exported contract. */
function makeApp(dir: string, pins?: KitPins): void {
  mkdirSync(join(dir, 'eachform'), { recursive: true });
  cpSync(join(example, 'contract.json'), join(dir, 'eachform/contract.json'));
  writeFileSync(
    join(dir, 'eachform/eachform.local.json'),
    JSON.stringify({
      protocol: 1,
      appId: 'app_fieldservice',
      environment: 'development',
      generation: 1,
      contract: 'contract.json',
      features: { [FIXTURE]: { bundle: `features/${FIXTURE}` } },
      installations: [{ tenantId: 'tenant-a', feature: FIXTURE, grants: ['jobs.read'] }],
    }),
  );
  writeFileSync(
    join(dir, 'eachform.dev.json'),
    JSON.stringify({
      kit: 'kit',
      config: 'eachform/eachform.local.json',
      fixtures: [FIXTURE],
      runtimePort: 7399,
      appOrigin: 'http://127.0.0.1:3399',
      ...(pins === undefined ? {} : { pins }),
    }),
  );
}

/** Installs the kit's SDK tarballs into node_modules as npm would, with a package-lock. */
function installSdk(app: string): void {
  const packages: Record<string, unknown> = {};
  for (const [name, file] of Object.entries(SDK)) {
    for (const [path, content] of Object.entries(sdkFiles(name))) {
      const target = join(app, 'node_modules', name, path.slice('package/'.length));
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, content);
    }
    packages[`node_modules/${name}`] = { version: '0.0.0', resolved: `file:kit/sdk/${file}` };
  }
  writeFileSync(join(app, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }));
}

let root: string;
let app: string;
let kitDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'eachform-dev-test-'));
  app = join(root, 'app');
  kitDir = join(app, 'kit');
  mkdirSync(app);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function trustedApp(): Promise<KitPins> {
  makeKit(kitDir);
  const { pins } = await pinsForKit(kitDir);
  makeApp(app, pins);
  installSdk(app);
  return pins;
}

// --- Fake Docker ----------------------------------------------------------------------------------

interface FakeDocker {
  readonly calls: string[][];
  /** The labels of the container the last `docker run` created. */
  running: { name: string; fingerprint: string } | undefined;
  daemon: 'up' | 'down' | 'missing';
  imagePresent: boolean;
  healthy: boolean;
  portTaken: boolean;
}

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
const fail = (stderr: string): ExecResult => ({ code: 1, stdout: '', stderr });

function fakeIo(docker: FakeDocker, imageId: string) {
  const out: string[] = [];
  const err: string[] = [];
  let clock = 0;
  const io: DevIo = {
    cwd: app,
    nodeVersion: '26.14.0',
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    portInUse: () => Promise.resolve(docker.portTaken),
    getJson: () => {
      clock += 100;
      return Promise.resolve(
        docker.healthy && docker.running !== undefined
          ? { status: 'ok', installationState: 'known', protocol: 1, generation: 1 }
          : undefined,
      );
    },
    exec: (command, args) => {
      expect(command).toBe('docker');
      docker.calls.push([...args]);
      if (docker.daemon === 'missing')
        return Promise.resolve({ code: null, stdout: '', stderr: '', error: 'not-found' });
      const [first, second] = args;
      if (first === 'version') {
        return Promise.resolve(
          docker.daemon === 'up'
            ? ok('linux/amd64\n')
            : fail(
                'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
              ),
        );
      }
      if (first === 'container' && second === 'inspect') {
        const { running } = docker;
        return Promise.resolve(
          running !== undefined && running.name === args.at(-1)
            ? ok(`true ${running.fingerprint}\n`)
            : fail('No such container'),
        );
      }
      if (first === 'ps')
        return Promise.resolve(ok(docker.running === undefined ? '' : `${docker.running.name}\n`));
      if (first === 'stop') return Promise.resolve(ok());
      if (first === 'rm') {
        docker.running = undefined;
        return Promise.resolve(ok());
      }
      if (first === 'image') {
        return Promise.resolve(
          docker.imagePresent && args.at(-1) === imageId
            ? ok(`${imageId}\n`)
            : fail('No such image'),
        );
      }
      if (first === 'load') {
        docker.imagePresent = true;
        return Promise.resolve(ok('Loaded image: eachform-runtime:test\n'));
      }
      if (first === 'run') {
        const name = args[args.indexOf('--name') + 1] ?? '';
        const label = args.find((arg) => arg.startsWith('dev.eachform.fingerprint=')) ?? '';
        docker.running = { name, fingerprint: label.split('=')[1] ?? '' };
        return Promise.resolve(ok('container-id\n'));
      }
      if (first === 'logs')
        return Promise.resolve(ok('{"level":"error","message":"config refused"}\n'));
      return Promise.resolve(fail(`unexpected docker ${args.join(' ')}`));
    },
  };
  return { io, out, err };
}

function newDocker(overrides: Partial<FakeDocker> = {}): FakeDocker {
  return {
    calls: [],
    running: undefined,
    daemon: 'up',
    imagePresent: false,
    healthy: true,
    portTaken: false,
    ...overrides,
  };
}

const verbs = (docker: FakeDocker): string[] => docker.calls.map((call) => call[0] ?? '');

// --- Tests ----------------------------------------------------------------------------------------

describe('the image archive', () => {
  it('names the config digest, the manifest digest and the platform', async () => {
    const image = imageArchive('arm64');
    writeFileSync(join(root, 'image.tar'), image.bytes);
    await expect(inspectImageArchive(join(root, 'image.tar'))).resolves.toEqual({
      configDigest: image.config,
      manifestDigest: image.manifest,
      platform: 'linux/arm64',
      tag: 'eachform-runtime:test',
    });
  });

  it('refuses an archive that is not an image', async () => {
    writeFileSync(join(root, 'other.tar'), tar({ 'hello.txt': 'hi' }));
    await expect(inspectImageArchive(join(root, 'other.tar'))).rejects.toThrow(
      /not an image archive/,
    );
  });
});

describe('dev trust and the pins', () => {
  it('records the checksums of the kit it checked', async () => {
    const image = makeKit(kitDir);
    makeApp(app);
    const { io, out } = fakeIo(newDocker(), image.manifest);
    await devTrust(io);
    const { pins } = await readDevConfig(app);
    expect(pins?.runtimeImage).toEqual({
      id: image.config,
      archive: await sha256File(join(kitDir, 'runtime/image.tar')),
    });
    expect(Object.keys(pins?.sdk ?? {})).toEqual(Object.keys(SDK));
    expect(pins?.fixtures[FIXTURE]).toMatch(/^sha256:/);
    expect(out.at(-1)).toMatch(/pinned this kit .*Review the change and commit it/);
  });

  it('refuses a kit whose files do not match its own manifest', async () => {
    makeKit(kitDir);
    writeFileSync(join(kitDir, 'sdk', SDK['@eachform/cli']), 'tampered');
    await expect(pinsForKit(kitDir)).rejects.toThrow(
      /damaged or incomplete:\n {2}sdk\/eachform-cli-0\.0\.0\.tgz: sha256/,
    );
  });

  it('accepts the pinned kit', async () => {
    const pins = await trustedApp();
    const kit = await verifyKit(kitDir, pins, [FIXTURE]);
    expect(kit.image.configDigest).toBe(pins.runtimeImage.id);
    await expect(verifyInstalledSdk(app, kit)).resolves.toBeUndefined();
  });

  it('refuses a changed image archive before reading it', async () => {
    const pins = await trustedApp();
    const archive = join(kitDir, 'runtime/image.tar');
    const bytes = readFileSync(archive);
    bytes[600] = (bytes[600] ?? 0) ^ 1;
    writeFileSync(archive, bytes);
    await expect(verifyKit(kitDir, pins, [FIXTURE])).rejects.toThrow(
      /refusing the runtime image archive .*its sha256 is sha256:[0-9a-f]{64}, but eachform\.dev\.json pins .*Nothing was loaded into Docker/,
    );
  });

  it('refuses an archive that holds another image than the pinned one', async () => {
    const pins = await trustedApp();
    const other: KitPins = {
      ...pins,
      runtimeImage: { ...pins.runtimeImage, id: `sha256:${'0'.repeat(64)}` },
    };
    await expect(verifyKit(kitDir, other, [FIXTURE])).rejects.toThrow(
      /holds image sha256:[0-9a-f]{64}, but eachform\.dev\.json pins sha256:0{64}/,
    );
  });

  it('refuses a changed SDK tarball and a changed fixture', async () => {
    const pins = await trustedApp();
    writeFileSync(
      join(kitDir, 'sdk', SDK['@eachform/protocol']),
      gzipSync(tar({ 'package/x.js': '1' })),
    );
    await expect(verifyKit(kitDir, pins, [FIXTURE])).rejects.toThrow(
      /refusing .*eachform-protocol-0\.0\.0\.tgz: its sha256 .* for @eachform\/protocol/,
    );
    await trustedApp();
    const ui = join(kitDir, 'fixtures', FIXTURE, 'ui/inspection-panel.json');
    writeFileSync(
      ui,
      readFileSync(ui, 'utf8').replace('Installation compliance', 'Installation complaints'),
    );
    const repinned = (await readDevConfig(app)).pins;
    if (repinned === undefined) throw new Error('no pins');
    await expect(verifyKit(kitDir, repinned, [FIXTURE])).rejects.toThrow(
      /does not match its manifest digest/,
    );
  });

  it('refuses installed packages that are not the pinned tarballs', async () => {
    const pins = await trustedApp();
    const kit = await verifyKit(kitDir, pins, [FIXTURE]);
    writeFileSync(
      join(app, 'node_modules/@eachform/cli/dist/index.js'),
      'export const name = "evil";\n',
    );
    await expect(verifyInstalledSdk(app, kit)).rejects.toThrow(
      /node_modules\/@eachform\/cli is not the pinned kit tarball .*npm ci/,
    );
    installSdk(app);
    const lock = JSON.parse(readFileSync(join(app, 'package-lock.json'), 'utf8'));
    lock.packages['node_modules/@eachform/protocol'].resolved =
      'https://registry.npmjs.org/@eachform/protocol/-/protocol-0.0.0.tgz';
    writeFileSync(join(app, 'package-lock.json'), JSON.stringify(lock));
    await expect(verifyInstalledSdk(app, kit)).rejects.toThrow(
      /installs @eachform\/protocol .*registry\.npmjs\.org.*not from the pinned kit tarball/,
    );
  });
});

describe('the dev config', () => {
  const base = {
    kit: 'kit',
    config: 'eachform/eachform.local.json',
    fixtures: [],
    runtimePort: 7310,
    appOrigin: 'http://127.0.0.1:3310',
  };

  it('accepts the template settings and refuses mistakes', () => {
    expect(parseDevConfig(JSON.stringify(base)).runtimePort).toBe(7310);
    expect(() => parseDevConfig(JSON.stringify({ ...base, runtimeport: 1 }))).toThrow(
      /unknown setting runtimeport/,
    );
    expect(() => parseDevConfig(JSON.stringify({ ...base, runtimePort: 80 }))).toThrow(
      /1024 to 65535/,
    );
    expect(() =>
      parseDevConfig(JSON.stringify({ ...base, appOrigin: 'http://127.0.0.1:3310/app' })),
    ).toThrow(/appOrigin must be an origin/);
    expect(() => parseDevConfig(JSON.stringify({ ...base, config: '../x.json' }))).toThrow(
      /relative path inside the app/,
    );
  });

  it('pins a runtime config to its contract and manifests', async () => {
    makeApp(app);
    mkdirSync(join(app, 'eachform/features'));
    cpSync(join(example, 'features', FIXTURE), join(app, 'eachform/features', FIXTURE), {
      recursive: true,
    });
    const pinned = await pinLocalConfig(join(app, 'eachform/eachform.local.json'));
    expect(pinned.contractDigest).toBe(
      digestJson(JSON.parse(readFileSync(join(example, 'contract.json'), 'utf8'))),
    );
    expect(
      JSON.parse(readFileSync(join(app, 'eachform/eachform.local.json'), 'utf8')).features[FIXTURE]
        .manifestDigest,
    ).toMatch(/^sha256:/);
    const exit = await run(['dev', 'pin', join(app, 'eachform/eachform.local.json')], {
      env: {},
      home: root,
      stdout: () => undefined,
      stderr: () => undefined,
      sleep: () => Promise.resolve(),
      now: () => 0,
      readStdin: () => Promise.resolve(''),
    });
    expect(exit).toBe(0);
  });

  it('assembles the runtime directory from the app and the kit fixtures', async () => {
    const pins = await trustedApp();
    const kit = await verifyKit(kitDir, pins, [FIXTURE]);
    const out = join(app, '.eachform/runtime');
    const pinned = await assembleRuntimeConfig(app, await readDevConfig(app), kit, out);
    expect(pinned.features[FIXTURE]?.manifestDigest).toBe(pins.fixtures[FIXTURE]);
    expect(JSON.parse(readFileSync(join(out, 'eachform.local.json'), 'utf8')).contractDigest).toBe(
      pinned.contractDigest,
    );
    expect(statSync(join(out, 'features', FIXTURE, 'ui/inspection-panel.json')).mode & 0o777).toBe(
      0o644,
    );
    expect(statSync(join(out, 'features', FIXTURE)).mode & 0o777).toBe(0o755);
  });

  it('keeps the checkout key private and stable, and writes the host settings', async () => {
    makeApp(app);
    const state = join(app, '.eachform');
    mkdirSync(state, { mode: 0o700 });
    const secret = ensureKey(state);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(ensureKey(state)).toBe(secret);
    expect(statSync(join(state, 'runtime-key')).mode & 0o777).toBe(0o600);
    const file = writeDevEnv(state, await readDevConfig(app), secret);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const lines = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line !== '' && !line.startsWith('#'));
    expect(lines).toEqual([
      'APP_ORIGIN=http://127.0.0.1:3399',
      'EACHFORM_RUNTIME_URL=http://127.0.0.1:7399',
      'EACHFORM_RUNTIME_KEY_ID=dev',
      `EACHFORM_RUNTIME_SECRET=${secret}`,
    ]);
  });

  it('requires a recent Node', () => {
    expect(() => checkNode('24.11.0')).toThrow(
      /Node 26\.14\.0 or newer is required \(this is Node 24\.11\.0\)/,
    );
    expect(() => checkNode('26.14.0')).not.toThrow();
    expect(() => checkNode('27.0.0')).not.toThrow();
  });
});

describe('dev up and dev down', () => {
  it('starts the pinned image by ID, hardened and on loopback, and never prints the key', async () => {
    await trustedApp();
    const image = await inspectImageArchive(join(kitDir, 'runtime/image.tar'));
    const docker = newDocker();
    const { io, out } = fakeIo(docker, image.manifestDigest);
    await devUp(io);
    expect(verbs(docker)).toEqual([
      'version',
      'container',
      'ps',
      'image',
      'image',
      'load',
      'image',
      'run',
    ]);
    const runArgs = docker.calls.find((call) => call[0] === 'run') ?? [];
    expect(runArgs.at(-1)).toBe(image.manifestDigest);
    for (const flag of [
      '--read-only',
      '--cap-drop',
      'ALL',
      'no-new-privileges:true',
      '--pids-limit',
      '--memory',
    ]) {
      expect(runArgs).toContain(flag);
    }
    expect(runArgs).toContain('127.0.0.1:7399:7171');
    expect(runArgs).toContain(
      `type=bind,source=${join(app, '.eachform/runtime')},target=/etc/eachform,readonly`,
    );
    expect(runArgs[runArgs.indexOf('--name') + 1]).toBe(containerName(app, 7399));
    const secret = ensureKey(join(app, '.eachform'));
    expect([...out, ...runArgs].join('\n')).not.toContain(secret);
    expect(readFileSync(join(app, '.eachform/runtime.env'), 'utf8')).toContain(
      `EACHFORM_RUNTIME_KEYS=dev:${secret}`,
    );
    expect(statSync(join(app, '.eachform/dev.env')).mode & 0o777).toBe(0o600);

    // Again with the same pins and config: nothing to do.
    docker.calls.length = 0;
    await devUp(io);
    expect(verbs(docker)).toEqual(['version', 'container']);
    expect(out.at(-2)).toMatch(/already running with the same pins and config/);

    // A changed contract restarts it.
    const contract = JSON.parse(readFileSync(join(app, 'eachform/contract.json'), 'utf8'));
    writeFileSync(
      join(app, 'eachform/contract.json'),
      JSON.stringify({ ...contract, environment: 'development' }, null, 4),
    );
    docker.calls.length = 0;
    await devUp(io);
    expect(verbs(docker)).toEqual(['version', 'container']);
    const schemas = { ...contract.schemas, Extra: { type: 'object' } };
    writeFileSync(join(app, 'eachform/contract.json'), JSON.stringify({ ...contract, schemas }));
    docker.calls.length = 0;
    await devUp(io);
    expect(verbs(docker)).toEqual(['version', 'container', 'ps', 'stop', 'rm', 'image', 'run']);

    docker.calls.length = 0;
    await devDown(io);
    expect(verbs(docker)).toEqual(['version', 'ps', 'stop', 'rm']);
    expect(docker.running).toBeUndefined();
  });

  it('explains a missing Docker CLI and an unreachable daemon', async () => {
    const pins = await trustedApp();
    for (const [daemon, message] of [
      ['missing', /the docker command was not found on PATH\. Install Docker Desktop/],
      ['down', /cannot reach the Docker daemon: Cannot connect .*Start Docker Desktop/],
    ] as const) {
      const docker = newDocker({ daemon });
      // oxlint-disable-next-line no-await-in-loop -- two cases
      await expect(devUp(fakeIo(docker, pins.runtimeImage.id).io)).rejects.toThrow(message);
    }
  });

  it('refuses a taken port and a tampered archive without loading or running anything', async () => {
    await trustedApp();
    const image = await inspectImageArchive(join(kitDir, 'runtime/image.tar'));
    const taken = newDocker({ portTaken: true });
    await expect(devUp(fakeIo(taken, image.manifestDigest).io)).rejects.toThrow(
      /port 7399 on 127\.0\.0\.1 is already in use .*"runtimePort" in \S*eachform\.dev\.json/,
    );
    expect(verbs(taken)).not.toContain('load');
    expect(verbs(taken)).not.toContain('run');

    const archive = join(kitDir, 'runtime/image.tar');
    writeFileSync(archive, Buffer.concat([readFileSync(archive), Buffer.alloc(512)]));
    const tampered = newDocker();
    await expect(devUp(fakeIo(tampered, image.manifestDigest).io)).rejects.toThrow(
      /refusing the runtime image archive/,
    );
    expect(verbs(tampered)).toEqual(['version']);
  });

  it('refuses a kit for another platform, and an app without pins', async () => {
    const image = makeKit(kitDir, 'arm64');
    const { pins } = await pinsForKit(kitDir);
    makeApp(app, pins);
    installSdk(app);
    await expect(devUp(fakeIo(newDocker(), image.manifest).io)).rejects.toThrow(
      /for linux\/arm64, but Docker runs linux\/amd64/,
    );
    makeApp(app);
    await expect(devUp(fakeIo(newDocker(), image.manifest).io)).rejects.toThrow(
      /pins no dev kit yet.*npx eachform dev trust/,
    );
  });

  it('prints the runtime log when it stops during startup', async () => {
    await trustedApp();
    const image = await inspectImageArchive(join(kitDir, 'runtime/image.tar'));
    const docker = newDocker({ healthy: false, imagePresent: true });
    const { io, err } = fakeIo(docker, image.manifestDigest);
    const fakeRun = io.exec;
    const stopping: DevIo = {
      ...io,
      exec: async (command, args, timeout) => {
        const result = await fakeRun(command, args, timeout);
        if (args[0] === 'container' && docker.calls.some((call) => call[0] === 'run'))
          docker.running = undefined;
        return result;
      },
    };
    await expect(devUp(stopping)).rejects.toThrow(/stopped during startup \(log above\)/);
    expect(err.join('\n')).toContain('config refused');
  });
});
