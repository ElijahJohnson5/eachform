import { defineConfig } from 'vitest/config';

// Browser tests against the built static site (`pnpm run test:e2e`; Chromium from
// `mise run e2e:browsers`). Not part of the root vitest projects: they need a build and a browser.
export default defineConfig({
  test: {
    include: ['tests/e2e/**/*.test.ts'],
    globalSetup: ['tests/e2e/global-setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    maxWorkers: 2,
  },
});
