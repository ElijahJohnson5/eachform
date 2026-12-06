import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

// The Phase 3 exit gate against the managed-mode stack (`mise run e2e:managed`): management,
// build worker, runtime in managed mode, reference app and Chromium. The test file starts its
// own stack (src/managed/stack.ts) because its scenarios stop and restart pieces of it. The M1
// Studio gate (src/studio.e2e.ts) runs here too, after it, with its own control database and
// only management's web server and the reference app. M3 slice 1 (src/equipment-managed.e2e.ts)
// publishes Equipment Management through the managed path on its own stack and control database,
// with no guard infrastructure. M3 slice 2 (src/issues-managed.e2e.ts and its scenario modules in
// src/issues-managed/) publishes Customer Issue Tracking with its action sequence the same way.
// M3 slice 3 (src/studio-publish.e2e.ts, stack in src/studio-publish/) runs Studio preview,
// publication request, provider approval, activation and rollback on its own control database.
// M3 slice 4 (src/guard-rollout.e2e.ts, stack in src/guard-rollout/) rolls the completion guard
// out, suspends it and rolls it back across two runtime instances on its own control database.
// M3 slice 5 (src/plan-guards.e2e.ts, steps in src/plan-guards/) does the same with completion
// guards built from feature plans (ADR-0022), on slice 4's stack with its own control database.
// M4 slice 1 (src/studio-authoring.e2e.ts, stack in src/studio-authoring/) runs conversational
// Studio drafts (ADR-0023) with the scripted adapter on its own control database. M4 slice 2
// (src/studio-draft-publish.e2e.ts, stack in src/studio-draft-publish/) builds, reviews, publishes
// and restores those drafts (ADR-0024) on its own control database. M4 slice 3
// (src/studio-refine.e2e.ts, steps in src/studio-refine/) refines a Studio-published revision
// (ADR-0025) on slice 2's stack with its own control database. All matched by src/studio*.e2e.ts.
// Pre-M5 (src/installation-compliance.e2e.ts, steps in src/installation-compliance/) publishes one
// plan with pages and a guard, gated on provider evidence (ADR-0026), through Studio and slice 4's
// coordinated rollout, on slice 4's stack with the Studio relay and its own control database.
// The M5′ rehearsal (src/m5-rehearsal.e2e.ts, stack and recorder in src/m5/) runs the owner's
// breadth script with the scripted model on the frozen stack `scripts/m5.sh up` starts; its
// real-model smoke (src/m5-real-model.e2e.ts) is skipped unless M5_REAL_MODEL=1 (paid calls).
export default defineConfig({
  resolve: {
    conditions: ['@eachform/source'],
    alias: {
      // The tests import the app's seed and login helpers, which are marked server-only.
      'server-only': fileURLToPath(
        new URL('../../apps/reference-field-service/src/test/server-only.ts', import.meta.url),
      ),
    },
  },
  test: {
    include: [
      'src/phase3*.e2e.ts',
      'src/studio*.e2e.ts',
      'src/equipment-managed.e2e.ts',
      'src/issues-managed.e2e.ts',
      'src/guard-rollout.e2e.ts',
      'src/plan-guards.e2e.ts',
      'src/installation-compliance.e2e.ts',
      'src/m5-rehearsal.e2e.ts',
      'src/m5-real-model.e2e.ts',
    ],
    fileParallelism: false,
    // Real builds, a real lease running out and control-plane outages: minutes, not seconds.
    // These are "not hung" bounds (docs/testing.md), not performance claims.
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
