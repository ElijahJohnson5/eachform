import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Resolve workspace packages to their TypeScript source (see each package.json "exports").
    conditions: ['@adaptive/source'],
  },
  test: {
    include: [
      'packages/*/src/**/*.test.{ts,tsx}',
      'examples/features/*/hooks/**/*.test.ts',
      'tests/*/src/**/*.test.ts',
      'apps/reference-field-service/src/**/*.test.ts',
    ],
    // Database tests need Postgres; they run in `mise run refapp:test` with the app's own config.
    exclude: [...configDefaults.exclude, '**/*.db.test.ts'],
    // When a package needs a different environment (e.g. jsdom for react-sdk),
    // switch to `test.projects` with `extends: true` rather than adding per-file pragmas.
  },
});
