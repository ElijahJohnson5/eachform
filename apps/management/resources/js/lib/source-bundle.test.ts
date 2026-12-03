import { describe, expect, it } from 'vitest';

import {
  BUNDLE_LIMITS,
  buildBundle,
  isBundlePath,
  readPicked,
  relativePath,
} from './source-bundle.ts';
import type { PickedFile } from './source-bundle.ts';

const encoder = new TextEncoder();

function file(path: string, text: string): PickedFile {
  const bytes = encoder.encode(text);
  return { path, size: bytes.length, bytes };
}

function fileIn(relative: string, text: string): File {
  const picked = new File([text], relative.split('/').at(-1) ?? relative);
  Object.defineProperty(picked, 'webkitRelativePath', { value: relative });
  return picked;
}

const manifest = file(
  'feature.json',
  JSON.stringify({ protocol: 1, id: 'installation-compliance' }),
);

/** A refusal whose problems mention `text`. */
function refusedWith(text: string) {
  return { ok: false, problems: expect.arrayContaining([expect.stringContaining(text)]) };
}

describe('isBundlePath (mirrors the server rule)', () => {
  it.each([
    'feature.json',
    'hooks/before-complete.ts',
    'ui/a/b/panel.json',
    'README.md',
    'ui/panel.v2.json',
  ])('accepts %s', (path) => {
    expect(isBundlePath(path)).toBe(true);
  });

  it.each([
    '../feature.json',
    '/feature.json',
    'hooks/../feature.json',
    './feature.json',
    'hooks\\x.ts',
    '.hidden.json',
    'a//b.json',
    'a/b/c/d/e.json',
    'hooks/x.js',
    'ui/a..b.json',
    'ui/a.json.',
    '.json',
    `${'a'.repeat(256)}.json`,
  ])('refuses %s', (path) => {
    expect(isBundlePath(path)).toBe(false);
  });
});

describe('buildBundle', () => {
  it('builds the source bundle the CLI pushes, base64 per file, skipping non-source', () => {
    const result = buildBundle([
      manifest,
      file('hooks/before-complete.ts', 'export const x = 1;\n'),
      file('node_modules/pkg/index.json', '{}'),
      file('dist/bundle.js', ''),
      file('package.json', '{}'),
      file('tsconfig.json', '{}'),
      file('.git/config.json', '{}'),
      file('scripts/bundle.sh', ''),
    ]);
    expect(result).toEqual({
      ok: true,
      bundle: {
        protocol: 1,
        feature: 'installation-compliance',
        files: {
          'feature.json': btoa(JSON.stringify({ protocol: 1, id: 'installation-compliance' })),
          'hooks/before-complete.ts': btoa('export const x = 1;\n'),
        },
      },
      skipped: [
        'node_modules/pkg/index.json',
        'dist/bundle.js',
        'package.json',
        'tsconfig.json',
        '.git/config.json',
        'scripts/bundle.sh',
      ],
      totalBytes: manifest.size + 20,
    });
  });

  it('encodes UTF-8 text byte for byte', () => {
    const text = 'Prüfung ✓\n';
    const bytes = encoder.encode(text);
    expect(buildBundle([manifest, file('README.md', text)])).toMatchObject({
      ok: true,
      bundle: { files: { 'README.md': btoa(String.fromCharCode(...bytes)) } },
    });
  });

  it('needs feature.json with a valid id, matching the feature being updated', () => {
    expect(buildBundle([file('README.md', 'x')])).toMatchObject(refusedWith('feature.json'));
    expect(buildBundle([file('feature.json', '{"id":"Bad Id"}')])).toMatchObject(
      refusedWith('no valid "id"'),
    );
    expect(buildBundle([manifest], 'another-feature')).toMatchObject(
      refusedWith('not "another-feature"'),
    );
  });

  it('refuses too many files, oversized files, deep paths and binary content', () => {
    const many = Array.from({ length: BUNDLE_LIMITS.maxFiles }, (_, index) =>
      file(`ui/p${index}.json`, '{}'),
    );
    expect(buildBundle([manifest, ...many])).toMatchObject(refusedWith('at most 64'));

    const big: PickedFile = {
      path: 'ui/big.json',
      size: BUNDLE_LIMITS.maxFileBytes + 1,
      bytes: null,
    };
    expect(buildBundle([manifest, big])).toMatchObject(refusedWith('ui/big.json'));
    expect(buildBundle([manifest, file('a/b/c/d/e.json', '{}')])).toMatchObject(
      refusedWith('a/b/c/d/e.json'),
    );
    const binary: PickedFile = { path: 'ui/x.json', size: 2, bytes: new Uint8Array([0xff, 0xfe]) };
    expect(buildBundle([manifest, binary])).toMatchObject(refusedWith('not UTF-8'));
  });

  it('refuses more than 1 MiB of source in total', () => {
    const chunk = 'x'.repeat(BUNDLE_LIMITS.maxFileBytes);
    const files = Array.from({ length: 5 }, (_, index) => file(`docs/part${index}.md`, chunk));
    expect(buildBundle([manifest, ...files])).toMatchObject(refusedWith('bytes of source'));
  });
});

describe('readPicked', () => {
  it('strips the picked directory name and reads only source files within the limit', async () => {
    const picked = await readPicked([
      new File(['{"id":"a"}'], 'feature.json'),
      fileIn('my-feature/ui/panel.json', '{}'),
      fileIn('my-feature/node_modules/x/huge.json', 'x'.repeat(10)),
    ]);
    expect(relativePath('my-feature/ui/panel.json')).toBe('ui/panel.json');
    expect(picked.map(({ path, bytes }) => ({ path, read: bytes !== null }))).toEqual([
      { path: 'feature.json', read: true },
      { path: 'ui/panel.json', read: true },
      { path: 'node_modules/x/huge.json', read: false },
    ]);
  });
});

describe('buildBundle path collisions', () => {
  it('refuses paths that clash ignoring case or that are also a directory', () => {
    expect(
      buildBundle([manifest, file('ui/Panel.json', '{}'), file('ui/panel.json', '{}')]),
    ).toMatchObject(refusedWith('differ only in case'));
    expect(
      buildBundle([manifest, file('ui.json', '{}'), file('ui.json/x.json', '{}')]),
    ).toMatchObject(refusedWith('also a directory'));
  });
});
