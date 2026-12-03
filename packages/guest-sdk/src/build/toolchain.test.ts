import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  currentToolchainPlatform,
  GUEST_TOOLCHAIN,
  resolveGuestToolchain,
  type ToolchainManifest,
  type ToolchainPlatform,
} from './toolchain.ts';

const PLATFORM: ToolchainPlatform = currentToolchainPlatform() ?? 'linux-x64';

let dir = '';
let extismDir = '';
let binaryenDir = '';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A manifest pinning the fake tools below for the current platform. */
function manifest(overrides: Partial<Record<string, string>> = {}): ToolchainManifest {
  const files = {
    'extism-js': sha256('fake extism-js'),
    'bin/wasm-merge': sha256('fake wasm-merge'),
    'bin/wasm-opt': sha256('fake wasm-opt'),
    ...overrides,
  };
  return {
    extismJs: {
      version: 'fake extism-js',
      dirEnv: 'FAKE_EXTISM_DIR',
      files: { [PLATFORM]: { 'extism-js': files['extism-js'] } },
    },
    binaryen: {
      version: 'fake binaryen',
      dirEnv: 'FAKE_BINARYEN_DIR',
      files: {
        [PLATFORM]: {
          'bin/wasm-merge': files['bin/wasm-merge'],
          'bin/wasm-opt': files['bin/wasm-opt'],
        },
      },
    },
  };
}

beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'guest-toolchain-test-')));
  extismDir = join(dir, 'extism');
  binaryenDir = join(dir, 'binaryen');
  await mkdir(extismDir);
  await mkdir(join(binaryenDir, 'bin'), { recursive: true });
  await writeFile(join(extismDir, 'extism-js'), 'fake extism-js');
  await writeFile(join(binaryenDir, 'bin', 'wasm-merge'), 'fake wasm-merge');
  await writeFile(join(binaryenDir, 'bin', 'wasm-opt'), 'fake wasm-opt');
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('resolveGuestToolchain', () => {
  it('returns verified absolute paths from explicit install directories', async () => {
    const toolchain = await resolveGuestToolchain({
      extismJsDir: extismDir,
      binaryenDir,
      manifest: manifest(),
    });
    expect(toolchain).toEqual({
      extismJs: join(extismDir, 'extism-js'),
      binaryenBin: join(binaryenDir, 'bin'),
      wasmOpt: join(binaryenDir, 'bin', 'wasm-opt'),
    });
  });

  it('reads the install directories from the manifest variables, never PATH', async () => {
    const env = { FAKE_EXTISM_DIR: extismDir, FAKE_BINARYEN_DIR: binaryenDir, PATH: '/usr/bin' };
    await expect(resolveGuestToolchain({ env, manifest: manifest() })).resolves.toMatchObject({
      extismJs: join(extismDir, 'extism-js'),
    });
    await expect(
      resolveGuestToolchain({ env: { PATH: env.PATH }, manifest: manifest() }),
    ).rejects.toThrow(/FAKE_EXTISM_DIR is not set/);
    await expect(
      resolveGuestToolchain({
        env: { ...env, FAKE_BINARYEN_DIR: 'relative/dir' },
        manifest: manifest(),
      }),
    ).rejects.toThrow(/must be an absolute path/);
  });

  it('refuses a binary whose sha256 does not match the pinned value', async () => {
    await expect(
      resolveGuestToolchain({
        extismJsDir: extismDir,
        binaryenDir,
        manifest: manifest({ 'bin/wasm-opt': sha256('the real wasm-opt') }),
      }),
    ).rejects.toThrow(/sha256 mismatch for .*wasm-opt.*Refusing to run an unpinned compiler/);
  });

  it('re-verifies a binary that changed after it was verified', async () => {
    const own = join(dir, 'changing');
    await mkdir(join(own, 'bin'), { recursive: true });
    await writeFile(join(own, 'bin', 'wasm-merge'), 'fake wasm-merge');
    await writeFile(join(own, 'bin', 'wasm-opt'), 'fake wasm-opt');
    const options = { extismJsDir: extismDir, binaryenDir: own, manifest: manifest() };
    await expect(resolveGuestToolchain(options)).resolves.toBeDefined();
    await writeFile(join(own, 'bin', 'wasm-opt'), 'swapped wasm-opt!');
    await expect(resolveGuestToolchain(options)).rejects.toThrow(/sha256 mismatch/);
  });

  it('refuses binaries that are symlinks out of their install directory', async () => {
    const own = join(dir, 'symlinked');
    await mkdir(own);
    await symlink(join(extismDir, 'extism-js'), join(own, 'extism-js'));
    await expect(
      resolveGuestToolchain({ extismJsDir: own, binaryenDir, manifest: manifest() }),
    ).rejects.toThrow(/symlink out of its install directory/);
  });

  it('refuses platforms without pinned hashes', async () => {
    const pinned = manifest();
    const unpinned: ToolchainManifest = { ...pinned, extismJs: { ...pinned.extismJs, files: {} } };
    await expect(
      resolveGuestToolchain({ extismJsDir: extismDir, binaryenDir, manifest: unpinned }),
    ).rejects.toThrow(/no pinned sha256 for platform/);
  });

  it('pins every supported platform for both tools', () => {
    for (const tool of [GUEST_TOOLCHAIN.extismJs, GUEST_TOOLCHAIN.binaryen]) {
      expect(Object.keys(tool.files).toSorted()).toEqual([
        'darwin-arm64',
        'darwin-x64',
        'linux-arm64',
        'linux-x64',
      ]);
      for (const files of Object.values(tool.files)) {
        for (const hash of Object.values(files)) {
          expect(hash).toMatch(/^[\da-f]{64}$/);
        }
      }
    }
  });

  it('verifies the installed toolchain (mise sets the install directories)', async () => {
    const toolchain = await resolveGuestToolchain();
    expect(toolchain.extismJs).toMatch(/extism-js$/);
    expect(toolchain.wasmOpt).toMatch(/wasm-opt$/);
  });
});
