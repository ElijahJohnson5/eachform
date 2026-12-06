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

/** The pure value rules an app bundles with the client (ADR-0035). */
const VALUES = '@eachform/protocol/values';
const VALUES_SOURCE = join(root, '../../protocol/src/field-values.ts');
/** Its source files, relative to `src`. */
const VALUES_INPUTS = [
  '../../protocol/src/exact-decimal.ts',
  '../../protocol/src/expression-eval.ts',
  '../../protocol/src/field-values-dates.ts',
  '../../protocol/src/field-values.ts',
  '../../protocol/src/form-rules.ts',
  '../../protocol/src/record-order.ts',
  '../../protocol/src/request-day.ts',
];

/**
 * Leaves every bare import (`react`, `@eachform/protocol`, `node:fs`, ...) external and records
 * it, so the test sees exactly which packages the client pulls in, independently of how (or
 * whether) they resolve on this machine. `@eachform/protocol/values` is recorded too, but
 * bundled from its source, so the checks below cover it as well.
 */
function recordPackages(packages: Set<string>): Plugin {
  return {
    name: 'record-packages',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^[^./]/ }, (args) => {
        packages.add(args.path);
        if (args.path === VALUES) return { path: VALUES_SOURCE };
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

  it('imports nothing at runtime but React and the pure value rules', () => {
    // `@eachform/protocol` is type-only: its runtime entry carries Ajv and hashing code. Its
    // `values` subpath (field kinds, ADR-0035) is pure functions over Intl, shared with the host
    // SDK so client and server checks are the same code; checked below for what it must not hold.
    // Its `menu` subpath (ADR-0041) is the pure menu arrangement the host SDK applies too, and
    // its `pages` subpath (ADR-0039) the pure page paths and after-save message fields.
    expect(readable.packages).toEqual([
      '@eachform/protocol/menu',
      '@eachform/protocol/pages',
      '@eachform/protocol/values',
      'react',
      'react/jsx-runtime',
    ]);
  });

  it('bundles only library sources, no tests or test helpers', () => {
    expect(readable.inputs.length).toBeGreaterThan(0);
    expect(readable.inputs.filter((name) => name.startsWith('../'))).toEqual(VALUES_INPUTS);
    for (const input of readable.inputs.filter((name) => !VALUES_INPUTS.includes(name))) {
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
    // About 134 KB minified with page paths, breadcrumbs and the after-save notice (ADR-0039), 117
    // KB with boards (ADR-0038: their validator, runtime and the default board
    // with pointer, keyboard and menu moves), 97 KB with conditions, computed values and their
    // exact decimal evaluator (ADR-0037), 88 KB with the field kinds' inputs, displays, checks and their pure value
    // rules (ADR-0035, `@eachform/protocol/values`) and summaries (E5-3: their validator,
    // renderer and default), 62 KB with draft pages in place (E4), 58 KB with action sequences
    // (M3 slice 2), 53 KB with page forms, links and record queries (slice 4), 42 KB with the
    // Phase 2 form runtime, 19 KB before it. The bound catches a pulled-in dependency (Ajv
    // alone is several times this size).
    expect(minified.minifiedBytes).toBeLessThan(144 * 1024);
  });
});
