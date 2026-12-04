import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildGuard, bundleGuard, GuardBuildError, WASM_OPT_FLAGS } from './build-guard.ts';
import { MAX_SOURCE_FILE_BYTES } from './bundle.ts';
import {
  currentToolchainPlatform,
  resolveGuestToolchain,
  type GuestToolchain,
  type ToolchainManifest,
} from './toolchain.ts';

const SECRET = 'build-guard-test-secret-canary';

let dir = '';
let root = '';
let counter = 0;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'guest-bundle-test-'));
  root = join(dir, 'feature');
  await mkdir(join(root, 'lib'), { recursive: true });
  await mkdir(join(dir, 'secrets'));
  // Files the build machine holds outside the feature: they must never reach a bundle.
  await writeFile(join(dir, 'secrets', 'secret.ts'), `export const secret = '${SECRET}';\n`);
  await writeFile(join(dir, 'secrets', 'secret.txt'), `${SECRET}\n`);
  await writeFile(join(root, 'lib', 'helper.ts'), `export const helper = 'helper-value';\n`);
  await writeFile(join(root, 'lib', 'data.json'), `{ "secret": "${SECRET}" }\n`);
  await writeFile(join(root, 'lib', 'notes.txt'), `${SECRET}\n`);
  await symlink(join(dir, 'secrets', 'secret.ts'), join(root, 'lib', 'link-out.ts'));
  await symlink(join(dir, 'secrets'), join(root, 'linked-dir'));
  await symlink(join(root, 'lib', 'helper.ts'), join(root, 'lib', 'alias.ts'));
  await symlink(join(root, 'lib', 'notes.txt'), join(root, 'lib', 'notes-alias.ts'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Writes a guard into the feature root (or `at`, relative to the root) and returns its path. */
async function source(contents: string, at = `guard-${(counter += 1)}.ts`): Promise<string> {
  const file = join(root, at);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
  return file;
}

/** A guard whose module body is `body`, after the SDK import. */
function guardWith(body: string): string {
  return `import { defineGuard } from '@eachform/guest';\n${body}\nexport const guard = defineGuard(() => ({ allowed: true }));\n`;
}

/** The bundler's error message for `file`; fails the test if the bundle succeeds. */
async function rejection(file: string, options: { root?: string } = {}): Promise<string> {
  const outcome = await bundleGuard({ source: file, root: options.root ?? root }).then(
    (bundle) => ({ bundle }),
    (error: unknown) => ({ error }),
  );
  if ('bundle' in outcome) {
    throw new Error(
      `expected ${file} to be rejected (bundle holds the secret: ${outcome.bundle.includes(SECRET)})`,
    );
  }
  if (!(outcome.error instanceof GuardBuildError)) {
    throw outcome.error;
  }
  return outcome.error.message;
}

/**
 * Fake compilers, pinned by their own hashes: extism-js records its arguments, environment and
 * working directory as the "module"; wasm-opt copies it and appends its own.
 */
async function fakeToolchain(): Promise<{ binaryenBin: string; toolchain: GuestToolchain }> {
  const base = join(await realpath(dir), `toolchain-${(counter += 1)}`);
  const extismDir = join(base, 'extism');
  const binaryenBin = join(base, 'binaryen', 'bin');
  await mkdir(extismDir, { recursive: true });
  await mkdir(binaryenBin, { recursive: true });
  const scripts: Record<string, string> = {
    // argv: guard.js -i interface.d.ts -o merged.wasm --skip-opt
    'extism-js': '#!/bin/sh\n{ echo "extism-js $*"; export -p; echo "cwd=$PWD"; } > "$5"\n',
    'bin/wasm-merge': '#!/bin/sh\nexit 1\n',
    // argv: <flags...> merged.wasm -o guard.wasm
    'bin/wasm-opt': `#!/bin/sh\n{ cat "$${WASM_OPT_FLAGS.length + 1}"; echo "wasm-opt $*"; export -p; } > "$${WASM_OPT_FLAGS.length + 3}"\n`,
  };
  const hashes: Record<string, string> = {};
  for (const [rel, script] of Object.entries(scripts)) {
    const file = rel === 'extism-js' ? join(extismDir, rel) : join(base, 'binaryen', rel);
    // oxlint-disable-next-line no-await-in-loop -- three fixture files
    await writeFile(file, script);
    // oxlint-disable-next-line no-await-in-loop -- see above
    await chmod(file, 0o755);
    hashes[rel] = createHash('sha256').update(script).digest('hex');
  }
  const platform = currentToolchainPlatform();
  if (platform === undefined) {
    throw new Error('no guest toolchain is pinned for this platform');
  }
  const manifest: ToolchainManifest = {
    extismJs: {
      version: 'fake extism-js',
      dirEnv: 'UNUSED',
      files: { [platform]: { 'extism-js': hashes['extism-js'] } },
    },
    binaryen: {
      version: 'fake binaryen',
      dirEnv: 'UNUSED',
      files: {
        [platform]: {
          'bin/wasm-merge': hashes['bin/wasm-merge'] ?? '',
          'bin/wasm-opt': hashes['bin/wasm-opt'] ?? '',
        },
      },
    },
  };
  const toolchain = await resolveGuestToolchain({
    extismJsDir: extismDir,
    binaryenDir: join(base, 'binaryen'),
    manifest,
  });
  return { binaryenBin, toolchain };
}

describe('bundleGuard', () => {
  it('bundles a guard with the SDK into ES2020 CommonJS exporting evaluate', async () => {
    const file = await source(
      `import { defineGuard } from '@eachform/guest';
       export const guard = defineGuard<{ v: number }>((e) => ({ allowed: e.input.v > 0 }));`,
    );
    const bundle = await bundleGuard({ source: file, root });
    expect(bundle).toContain('module.exports');
    expect(bundle).toContain('evaluate');
    expect(bundle).toContain('serializeGuardResult');
    expect(bundle).not.toMatch(/\brequire\(/);
    // The SDK imports @eachform/protocol for types only; none of its runtime may reach the guest.
    expect(bundle).not.toMatch(/ajv|noble|sha256|adaptive\.invalid|PROTOCOL_VERSION/i);
    // Module ids are root-relative: nothing about the build machine's paths is embedded.
    expect(bundle).not.toContain(dir);
  });

  it('rejects the retired @adaptive/guest package name', async () => {
    const file = await source(
      `import { defineGuard } from '@adaptive/guest';\nexport const guard = defineGuard(() => ({ allowed: true }));`,
    );
    expect(await rejection(file)).toMatch(/package import "@adaptive\/guest"/);
  });

  it('allows relative .ts imports inside the root, including symlinks that stay inside', async () => {
    const file = await source(
      `import { defineGuard } from '@eachform/guest';
       import { helper } from '../lib/helper.ts';
       import { helper as again } from '../lib/alias.ts';
       export const guard = defineGuard(() => ({ allowed: helper === again }));`,
      'nested/guard.ts',
    );
    const bundle = await bundleGuard({ source: file, root });
    expect(bundle).toContain('helper-value');
  });

  it('requires a `guard` export', async () => {
    const file = await source(`export const other = 1;`);
    expect(await rejection(file)).toMatch(/guard/);
  });

  it('defaults the root to the guard directory', async () => {
    const file = await source(
      guardWith(`import { helper } from '../lib/helper.ts'; void helper;`),
      'nested/default-root.ts',
    );
    expect(await rejection(file, { root: join(root, 'nested') })).toMatch(
      /escapes the feature source root/,
    );
    await expect(bundleGuard({ source: file })).rejects.toThrow(/escapes the feature source root/);
  });

  it('rejects a guard source outside the root', async () => {
    const message = await rejection(join(dir, 'secrets', 'secret.ts'));
    expect(message).toMatch(/not inside the feature source root/);
  });

  it('rejects oversized source files', async () => {
    const file = await source(guardWith(`// ${'x'.repeat(MAX_SOURCE_FILE_BYTES)}`));
    expect(await rejection(file)).toMatch(/limited to/);
  });

  // Finding 2: one case per class of import the bundler must refuse.
  it.each([
    [
      'an absolute path',
      () =>
        `import { secret } from ${JSON.stringify(join(dir, 'secrets', 'secret.ts'))}; export const used = [secret];`,
      /absolute import/,
    ],
    [
      '/proc/self/environ',
      () => `import env from '/proc/self/environ'; export const used = [env];`,
      /absolute import/,
    ],
    [
      'a ../ escape',
      () => `import { secret } from '../secrets/secret.ts'; export const used = [secret];`,
      /escapes the feature source root/,
    ],
    [
      'a nested ../ escape',
      () => `import { secret } from './lib/../../secrets/secret.ts'; export const used = [secret];`,
      /escapes the feature source root/,
    ],
    [
      'a symlinked file leaving the root',
      () => `import { secret } from './lib/link-out.ts'; export const used = [secret];`,
      /resolves outside the feature source root/,
    ],
    [
      'a symlinked directory leaving the root',
      () => `import { secret } from './linked-dir/secret.ts'; export const used = [secret];`,
      /resolves outside the feature source root/,
    ],
    [
      'a .ts symlink to a non-code file',
      () => `import notes from './lib/notes-alias.ts'; export const used = [notes];`,
      /resolves to a \.txt file/,
    ],
    [
      'a node: built-in',
      () => `import { readFileSync } from 'node:fs'; export const used = [readFileSync];`,
      /URL or built-in import "node:fs"/,
    ],
    [
      'a bare built-in',
      () => `import { readFileSync } from 'fs'; export const used = [readFileSync];`,
      /package import "fs"/,
    ],
    [
      'an npm package',
      () => `import leftPad from 'left-pad'; export const used = [leftPad];`,
      /package import "left-pad"/,
    ],
    [
      'another workspace package',
      () =>
        `import { PROTOCOL_VERSION } from '@eachform/protocol'; export const used = [PROTOCOL_VERSION];`,
      /package import "@eachform\/protocol"/,
    ],
    [
      'a data: URL',
      () => `import x from 'data:text/javascript,export default 1'; export const used = [x];`,
      /URL or built-in import/,
    ],
    [
      'a file: URL',
      () =>
        `import x from ${JSON.stringify(`file://${join(dir, 'secrets', 'secret.ts')}`)}; export const used = [x];`,
      /URL or built-in import/,
    ],
    [
      'a JSON file',
      () => `import data from './lib/data.json'; export const used = [data];`,
      /must name a \.ts or \.js file/,
    ],
    [
      'a text file',
      () => `import notes from './lib/notes.txt'; export const used = [notes];`,
      /must name a \.ts or \.js file/,
    ],
    [
      'an extension-less specifier',
      () => `import { helper } from './lib/helper'; export const used = [helper];`,
      /must name a \.ts or \.js file/,
    ],
    [
      'a query suffix',
      () => `import { helper } from './lib/helper.ts?raw'; export const used = [helper];`,
      /must name a \.ts or \.js file|not allowed/,
    ],
    [
      'a text import attribute',
      () =>
        `import helper from './lib/helper.ts' with { type: 'text' }; export const used = [helper];`,
      /import attributes are not allowed/,
    ],
    [
      'a json import attribute',
      () => `import data from './lib/data.json' with { type: 'json' }; export const used = [data];`,
      /import attributes are not allowed/,
    ],
    [
      'a file import attribute on an absolute path',
      () =>
        `import env from '/proc/self/environ' with { type: 'file' }; export const used = [env];`,
      /import attributes are not allowed|absolute import/,
    ],
    ['dynamic import()', () => `export const later = import('./lib/helper.ts');`, /dynamic import/],
    [
      'non-literal dynamic import()',
      () => `const name = './lib/helper.ts'; export const later = import(name);`,
      /import/,
    ],
    [
      'require()',
      () =>
        `declare const require: (id: string) => unknown; export const h = require('./lib/helper.ts');`,
      /require\("\.\/lib\/helper\.ts"\) is not allowed/,
    ],
    [
      'non-literal require()',
      () =>
        `declare const require: (id: string) => unknown; const id = './lib/helper.ts'; export const h = require(id);`,
      /require/,
    ],
  ])('rejects %s', async (_name, body, expected) => {
    const file = await source(guardWith(body()));
    expect(await rejection(file)).toMatch(expected);
  });
});

describe('buildGuard', () => {
  const canaryName = 'EACHFORM_BUILD_GUARD_TEST_CANARY';
  const canary = 'build-guard-test-env-canary';

  it('runs the compilers with an empty environment and a private temp working directory', async () => {
    process.env[canaryName] = canary;
    try {
      const { binaryenBin, toolchain } = await fakeToolchain();
      const file = await source(guardWith(''));
      const outFile = join(dir, 'out', 'env.wasm');
      await buildGuard({ source: file, root, outFile, toolchain });
      const seen = await readFile(outFile, 'utf8');
      expect(seen).toContain('extism-js guard.js -i interface.d.ts -o merged.wasm --skip-opt');
      expect(seen).toContain(`wasm-opt ${WASM_OPT_FLAGS.join(' ')} merged.wasm -o guard.wasm`);
      // The canary from the parent environment reaches neither compiler.
      expect(seen).not.toContain(canary);
      expect(seen).not.toContain(canaryName);
      // extism-js sees only the pinned Binaryen dir on PATH and a private TMPDIR (plus what sh
      // itself exports); nothing else from the parent (HOME, NODE_OPTIONS, .env values, ...).
      const exported = new Set([...seen.matchAll(/^export (\w+)/gm)].map((match) => match[1]));
      expect(
        [...exported].filter((name) => !['PATH', 'TMPDIR', 'PWD', 'OLDPWD'].includes(name ?? '')),
      ).toEqual([]);
      expect(seen).toContain(`PATH='${binaryenBin}'`);
      const cwd = /^cwd=(.*)$/m.exec(seen)?.[1] ?? '';
      expect(cwd.startsWith(await realpath(tmpdir()))).toBe(true);
      expect(cwd).toMatch(/eachform-guard-/);
    } finally {
      delete process.env[canaryName];
    }
  });

  it('fails the build when the compiler fails', async () => {
    const { binaryenBin, toolchain } = await fakeToolchain();
    const failing = { ...toolchain, extismJs: join(binaryenBin, 'wasm-merge') };
    const file = await source(guardWith(''));
    await expect(
      buildGuard({
        source: file,
        root,
        outFile: join(dir, 'out', 'fail.wasm'),
        toolchain: failing,
      }),
    ).rejects.toThrow(/guard compiler \(extism-js\) for .* exited with code 1/);
  });
});
