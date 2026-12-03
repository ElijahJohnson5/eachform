import { defineConfig } from 'vitest/config';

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
    ],
    // When a package needs a different environment (e.g. jsdom for react-sdk),
    // switch to `test.projects` with `extends: true` rather than adding per-file pragmas.
  },
});
