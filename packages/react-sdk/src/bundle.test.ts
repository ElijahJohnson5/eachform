/**
 * @vitest-environment node
 */
// The client entry point is bundled for browsers: it must not carry server code. Bundles
// `src/index.ts` with esbuild the way an app bundler would (React external) and checks what went
// in. The only test in this package that opts out of jsdom: esbuild's JS API refuses to start
// when `TextEncoder` and `Uint8Array` come from different realms, as they do under jsdom.
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';
import type { Plugin } from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';

const root = dirname(fileURLToPath(import.meta.url));

interface Bundle {
  readonly code: string;
  readonly minifiedBytes: number;
  /** Bare specifiers the client entry imports at runtime (all left external). */
  readonly packages: readonly string[];
  /** Source files in the bundle, relative to `src`. */
  readonly inputs: readonly string[];
}

/**
 * Leaves every bare import (`react`, `@eachform/protocol`, `node:fs`, ...) external and records
 * it, so the test sees exactly which packages the client pulls in, independently of how (or
 * whether) they resolve on this machine.
 */
function recordPackages(packages: Set<string>): Plugin {
  return {
    name: 'record-packages',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^[^./]/ }, (args) => {
        packages.add(args.path);
        return { path: args.path, external: true };
      });
    },
  };
}

async function bundle(minify: boolean): Promise<Bundle> {
  const packages = new Set<string>();
  const result = await build({
    entryPoints: [join(root, 'index.ts')],
    // The library's compiler options (automatic JSX runtime), not the solution tsconfig.json.
    tsconfig: join(root, '../tsconfig.lib.json'),
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2024',
    minify,
    metafile: true,
    logLevel: 'silent',
    plugins: [recordPackages(packages)],
  });
  const code = result.outputFiles[0]?.text ?? '';
  return {
    code,
    minifiedBytes: new TextEncoder().encode(code).byteLength,
    packages: [...packages].toSorted(),
    inputs: Object.keys(result.metafile.inputs)
      .map((input) => relative(root, input))
      .toSorted(),
  };
}

describe('client bundle', () => {
  let readable: Bundle;
  let minified: Bundle;

  beforeAll(async () => {
    [readable, minified] = await Promise.all([bundle(false), bundle(true)]);
  });

  it('imports nothing at runtime but React', () => {
    // `@eachform/protocol` is type-only: its runtime entry carries Ajv and hashing code.
    expect(readable.packages).toEqual(['react', 'react/jsx-runtime']);
  });

  it('bundles only library sources, no tests or test helpers', () => {
    expect(readable.inputs.length).toBeGreaterThan(0);
    for (const input of readable.inputs) {
      expect(input).toMatch(/^[a-z-]+\.tsx?$/);
      expect(input).not.toMatch(/\.test\.|^test-/);
    }
  });

  it.each([
    'node:',
    'ajv',
    'Ajv',
    'new Function',
    'eval(',
    'innerHTML',
    'dangerouslySetInnerHTML',
    'signing',
    'x-eachform-signature',
    'x-eachform-key-id',
    'createHmac',
  ])('does not contain %j', (needle) => {
    expect(readable.code).not.toContain(needle);
    expect(minified.code).not.toContain(needle);
  });

  it('stays small', () => {
    // About 74 KB minified with summaries (E5-3: their validator, renderer and default), 62 KB
    // with draft pages in place (E4), 58 KB with action sequences (M3 slice 2), 53 KB with page
    // forms, links and record queries (slice 4), 42 KB with the Phase 2 form runtime, 19 KB
    // before it. The bound catches a pulled-in dependency (Ajv
    // alone is several times this size).
    expect(minified.minifiedBytes).toBeLessThan(80 * 1024);
  });
});
