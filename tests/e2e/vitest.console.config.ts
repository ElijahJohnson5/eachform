import { defineConfig } from 'vitest/config';

// DF-9 (docs/plans/console-dogfood-plan.md §3): an organization customizes the Console itself from
// Studio, end to end (src/console-dogfood.e2e.ts, stack and steps in src/console-dogfood/). It
// starts its own stack the way `mise run console:dev` does (management with the Console's own
// features and Studio on, the Console's runtime, the authoring engine on the scripted model, the
// build worker), on its own ports, control database and storage role, so it can run beside the
// other suites. It needs no reference app.
export default defineConfig({
  resolve: { conditions: ['@eachform/source'] },
  test: {
    include: ['src/console-dogfood.e2e.ts'],
    fileParallelism: false,
    // Real builds, restarts of management and runtime syncs: "not hung" bounds (docs/testing.md).
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
