import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Resolve workspace packages to their TypeScript source (see each package.json "exports").
    conditions: ['@eachform/source'],
  },
  // Tests in the node environment resolve through Vite's SSR environment, which does not read
  // `resolve.conditions`: without this, a package importing another workspace package (the CLI
  // importing @eachform/server) loaded that package's built dist, failing before `tsc -b` and
  // testing stale code after.
  ssr: { resolve: { conditions: ['@eachform/source'] } },
  test: {
    // Hang ceilings, not performance bounds: a test asserts its own timing (or, better, none;
    // `docs/testing.md`). Vitest's 5 s default failed healthy tests on a saturated machine.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // One project per test environment. `extends: true` inherits the root config (resolve
    // conditions above). Put a package in a DOM project instead of adding per-file pragmas.
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: [
            'packages/*/src/**/*.test.{ts,tsx}',
            'examples/features/*/hooks/**/*.test.ts',
            'tests/*/src/**/*.test.ts',
            'apps/reference-field-service/src/**/*.test.ts',
          ],
          // Reference-app database tests need Postgres; they run in `mise run refapp:test`.
          exclude: [
            ...configDefaults.exclude,
            'packages/react-sdk/**',
            'packages/studio/**',
            '**/*.db.test.ts',
          ],
          // SDK deadlines run on a manual clock that only the test advances (test-clock.ts).
          setupFiles: ['packages/server-sdk/src/test-setup.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'dom',
          environment: 'jsdom',
          include: [
            'packages/react-sdk/src/**/*.test.{ts,tsx}',
            'packages/studio/src/**/*.test.{ts,tsx}',
          ],
        },
      },
      // The management UI (jsdom, `@/` alias): its own config in apps/management.
      'apps/management/vitest.config.ts',
    ],
  },
});
