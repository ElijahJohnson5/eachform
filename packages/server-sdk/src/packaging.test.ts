// The SDK packages' manifests as they are packed (`pnpm pack`): `publishConfig.exports` replaces
// `exports`, so a tarball never names the workspace-only `@eachform/source` condition or its
// `src/` files, and tests and build info stay out of `files`. `mise run onboarding:smoke` checks
// the packed tarballs themselves in an app outside the workspace.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

type Conditions = Record<string, string>;

interface Manifest {
  readonly name: string;
  readonly files: readonly string[];
  readonly exports: Record<string, Conditions>;
  readonly publishConfig?: { readonly exports?: Record<string, Conditions> };
  readonly bin?: Record<string, string>;
}

const SOURCE_CONDITION = '@eachform/source';
const PACKAGES = ['protocol', 'server-sdk', 'react-sdk', 'cli'] as const;
/**
 * Files a package ships besides dist: the CLI's project-file schema (eachform.json `$schema`) and
 * the probe-answer schema a host in another language implements.
 */
const EXTRA_FILES: Readonly<Record<(typeof PACKAGES)[number], readonly string[]>> = {
  protocol: [],
  'server-sdk': [],
  'react-sdk': [],
  cli: ['eachform.schema.json', 'eachform-probe.schema.json'],
};

async function manifest(dir: string): Promise<Manifest> {
  const url = new URL(`../../${dir}/package.json`, import.meta.url);
  const parsed: Manifest = JSON.parse(await readFile(fileURLToPath(url), 'utf8'));
  return parsed;
}

function withoutSourceCondition(exports: Record<string, Conditions>): Record<string, Conditions> {
  return Object.fromEntries(
    Object.entries(exports).map(([path, conditions]) => [
      path,
      Object.fromEntries(Object.entries(conditions).filter(([name]) => name !== SOURCE_CONDITION)),
    ]),
  );
}

describe.each(PACKAGES)('packages/%s packs as an installable package', (dir) => {
  it('publishes the workspace exports minus the source condition, in the same order', async () => {
    const pkg = await manifest(dir);
    const published = pkg.publishConfig?.exports;
    expect(published).toEqual(withoutSourceCondition(pkg.exports));
    // Same key order too: `types` must stay ahead of the runtime conditions.
    expect(JSON.stringify(published)).toBe(JSON.stringify(withoutSourceCondition(pkg.exports)));
    for (const conditions of Object.values(published ?? {})) {
      expect(Object.keys(conditions)[0]).toBe('types');
      for (const target of Object.values(conditions)) expect(target).toMatch(/^\.\/dist\//);
    }
    for (const target of Object.values(pkg.bin ?? {})) expect(target).toMatch(/^\.\/dist\//);
  });

  it('ships dist without tests or build info, and only the named extra files', async () => {
    const { files } = await manifest(dir);
    expect(files).toContain('dist');
    expect(files).toContain('!dist/**/*.test.*');
    expect(files).toContain('!dist/**/.tsbuildinfo');
    expect(
      files.filter((entry) => !entry.startsWith('dist') && !entry.startsWith('!dist')),
    ).toEqual(EXTRA_FILES[dir]);
  });
});
