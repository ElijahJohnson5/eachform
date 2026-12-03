import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

// The app's full suite, including the database tests (`*.db.test.ts`). Run it with
// `mise run refapp:test`, which starts from a migrated `fieldservice_test` database. The root
// vitest config runs only the unit tests, so `mise run check` needs no Postgres.
export default defineConfig({
  resolve: {
    // Workspace packages (@adaptive/*) resolve to their TypeScript source.
    conditions: ['@adaptive/source'],
    alias: {
      // `server-only` throws outside a React Server Components build; tests are server code.
      'server-only': fileURLToPath(new URL('src/test/server-only.ts', import.meta.url)),
    },
  },
  test: {
    include: ['src/**/*.test.ts', 'app/**/*.test.ts'],
    globalSetup: ['src/test/global-setup.ts'],
    // A fake Adaptive runtime for the guard calls (tests/e2e runs the real one).
    setupFiles: ['src/test/adaptive-env.ts'],
    // The database tests share one database and reseed it before each test.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
