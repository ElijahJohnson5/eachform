import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

// Exit-gate tests. Run them with `mise run e2e` (Postgres up; builds the app, the feature bundle
// and the runtime first). Files are `*.e2e.ts` so the root config (`mise run check`) skips them.
export default defineConfig({
  resolve: {
    conditions: ['@eachform/source'],
    alias: {
      // The tests import the app's seed/login helpers, which are marked server-only.
      'server-only': fileURLToPath(
        new URL('../../apps/reference-field-service/src/test/server-only.ts', import.meta.url),
      ),
    },
  },
  test: {
    include: ['src/**/*.e2e.ts'],
    // The Phase 3 managed-mode suite and the M1 Studio suite have their own stack and config
    // (vitest.managed.config.ts).
    exclude: [
      'src/phase3*.e2e.ts',
      'src/studio*.e2e.ts',
      'src/equipment-managed.e2e.ts',
      'src/issues-managed.e2e.ts',
      'src/guard-rollout.e2e.ts',
      'src/plan-guards.e2e.ts',
      'src/installation-compliance.e2e.ts',
      'src/m5-rehearsal.e2e.ts',
      'src/m5-real-model.e2e.ts',
      // DF-9: the Console as its own host, with its own stack (vitest.console.config.ts).
      'src/console-dogfood.e2e.ts',
    ],
    globalSetup: ['src/global-setup.ts'],
    // One shared database, runtime and app: test files run one after another.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
