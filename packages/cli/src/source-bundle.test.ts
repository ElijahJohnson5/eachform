import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { base64Decode, digestJson } from '@eachform/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildSourceBundle } from './source-bundle.ts';

const FEATURE_JSON = JSON.stringify({ protocol: 1, id: 'demo-feature', version: '1.0.0' });

let dir: string;
let outside: string;

function put(path: string, content: string | Buffer = '{}'): void {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'p3s-feature-'));
  outside = mkdtempSync(join(tmpdir(), 'p3s-outside-'));
  writeFileSync(join(outside, 'secret.ts'), 'export const secret = 1;');
  put('feature.json', FEATURE_JSON);
  put('storage.json');
  put('ui/panel.json');
  put('hooks/before-complete.ts', "import { guard } from '@eachform/guest';\n");
  put('hooks/lib/rules.ts', 'export const rule = 1;\n');
  put('tests/acceptance.json', '{"cases":[]}');
  put('README.md', '# Demo\n');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('buildSourceBundle', () => {
  it('packs the layout files into a canonical, validated bundle', () => {
    const built = buildSourceBundle(dir);
    expect(built.bundle.feature).toBe('demo-feature');
    expect(Object.keys(built.bundle.files).toSorted()).toEqual([
      'README.md',
      'feature.json',
      'hooks/before-complete.ts',
      'hooks/lib/rules.ts',
      'storage.json',
      'tests/acceptance.json',
      'ui/panel.json',
    ]);
    const decoded = base64Decode(built.bundle.files['feature.json'] ?? '');
    expect(new TextDecoder().decode(decoded)).toBe(FEATURE_JSON);
    expect(built.sourceDigest).toBe(digestJson(built.bundle));
    expect(new TextDecoder().decode(built.bytes)).toBe(
      JSON.stringify(JSON.parse(new TextDecoder().decode(built.bytes))),
    );
    // Same tree, same digest: pushing twice is idempotent.
    expect(buildSourceBundle(dir).sourceDigest).toBe(built.sourceDigest);
  });

  it('skips hidden entries, node_modules, dist, tests and off-layout files without reading them', () => {
    put('.git/config', 'x');
    put('.DS_Store', 'x');
    put('package.json');
    put('tsconfig.json');
    put('scripts/bundle.ts', 'x');
    put('hooks/before-complete.test.ts', 'x');
    put('dist/bundle.js', 'x');
    put('ui/nested/deep.json');
    mkdirSync(join(dir, 'hooks/node_modules'));
    // Off-layout symlinks are skipped, never followed.
    symlinkSync(join(outside, 'secret.ts'), join(dir, 'scripts/link.ts'));
    symlinkSync(outside, join(dir, 'hooks/node_modules/@eachform'));
    const built = buildSourceBundle(dir);
    expect(Object.keys(built.bundle.files)).toHaveLength(7);
    expect(built.skipped).toEqual(
      expect.arrayContaining([
        '.git/',
        '.DS_Store',
        'package.json',
        'tsconfig.json',
        'scripts/bundle.ts',
        'scripts/link.ts',
        'hooks/before-complete.test.ts',
        'hooks/node_modules/',
        'dist/',
        'ui/nested/deep.json',
      ]),
    );
  });

  it.each([
    ['a symlinked hook', () => symlinkSync(join(outside, 'secret.ts'), join(dir, 'hooks/evil.ts'))],
    [
      'a symlinked manifest',
      () => {
        rmSync(join(dir, 'storage.json'));
        symlinkSync(join(outside, 'secret.ts'), join(dir, 'storage.json'));
      },
    ],
    [
      'a symlink in place of hooks/',
      () => {
        rmSync(join(dir, 'hooks'), { recursive: true });
        symlinkSync(outside, join(dir, 'hooks'));
      },
    ],
  ] as const)('refuses %s', (_name, plant) => {
    plant();
    expect(() => buildSourceBundle(dir)).toThrow(/symlink/);
  });

  it('refuses a FIFO on the layout (and never blocks reading it)', () => {
    execFileSync('mkfifo', [join(dir, 'hooks/pipe.ts')]);
    expect(() => buildSourceBundle(dir)).toThrow(/not a regular file/);
  });

  it('refuses files over 256 KiB before reading them, and over 1 MiB in total', () => {
    put('hooks/big.ts', Buffer.alloc(256 * 1024 + 1, 0x61));
    expect(() => buildSourceBundle(dir)).toThrow(/hooks\/big.ts is larger than 262144 bytes/);
    rmSync(join(dir, 'hooks/big.ts'));
    for (let i = 0; i < 5; i += 1) put(`hooks/part${i}.ts`, Buffer.alloc(250 * 1024, 0x61));
    expect(() => buildSourceBundle(dir)).toThrow(/1048576 bytes in total/);
  });

  it('refuses more than 64 files', () => {
    for (let i = 0; i < 64; i += 1) put(`hooks/h${i}.ts`, 'x');
    expect(() => buildSourceBundle(dir)).toThrow(/more than 64 files/);
  });

  it('refuses text that is not UTF-8', () => {
    put('hooks/latin1.ts', Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    expect(() => buildSourceBundle(dir)).toThrow(/hooks\/latin1.ts is not UTF-8/);
  });

  it('needs feature.json and a feature id that matches it', () => {
    expect(() => buildSourceBundle(dir, 'other-feature')).toThrow(/does not match/);
    expect(buildSourceBundle(dir, 'demo-feature').bundle.feature).toBe('demo-feature');
    rmSync(join(dir, 'feature.json'));
    expect(() => buildSourceBundle(dir)).toThrow(/has no feature.json/);
  });

  it('packs a declarative bundle (manifest.json and pages) byte for byte', () => {
    rmSync(join(dir, 'feature.json'));
    rmSync(join(dir, 'hooks'), { recursive: true });
    const manifest = '{\n  "id": "plan-feature",\n  "protocol": 1\n}\n';
    put('manifest.json', manifest);
    put('pages/list.json', '{"protocol":1}\n');
    put('regions/job-details-main.json', '{"protocol":1}\n');
    put('navigation/app-navigation.json', '{"protocol":1}\n');
    const built = buildSourceBundle(dir);
    expect(built.bundle.feature).toBe('plan-feature');
    expect(Object.keys(built.bundle.files).toSorted()).toEqual([
      'README.md',
      'manifest.json',
      'navigation/app-navigation.json',
      'pages/list.json',
      'regions/job-details-main.json',
      'storage.json',
      'tests/acceptance.json',
      'ui/panel.json',
    ]);
    const decoded = base64Decode(built.bundle.files['manifest.json'] ?? '');
    expect(new TextDecoder().decode(decoded)).toBe(manifest);
    // A template and a built manifest together are ambiguous.
    put('feature.json', FEATURE_JSON);
    expect(() => buildSourceBundle(dir)).toThrow(/has both feature.json/);
  });

  it('runs the protocol checks: paths that differ only in case', () => {
    put('ui/Panel.json');
    expect(() => buildSourceBundle(dir)).toThrow(/not a valid source bundle \(semantic\)/);
  });

  it('refuses a missing directory', () => {
    expect(() => buildSourceBundle(join(dir, 'nope'))).toThrow(/cannot open/);
  });
});
