/**
 * The benchmark's host side: a real `@eachform/server` with the reference app's guard hook,
 * registered exactly as `apps/reference-field-service/src/server/eachform.ts` does.
 */

import type { JobBeforeCompleteInput } from '@eachform/protocol';
import { createEachformServer, protocolSchema } from '@eachform/server';
import type { EachformServer, GuardHook, TrustedContext } from '@eachform/server';

/** The reference app's application id and environment (its contract and runtime config). */
export const APP_ID = 'fieldservice';
export const ENVIRONMENT = 'development';
/** Tenant installed with one copy of the reference guard. */
export const TENANT_ONE_GUARD = 'bench-1-guard';
/** Tenant installed with three copies of the reference guard (three features, one hook). */
export const TENANT_THREE_GUARDS = 'bench-3-guards';

/**
 * A completion the reference guard allows after running every check (commercial, over $5,000,
 * three verified photos, checklist complete, supervisor approved), so each guard does its full
 * work and the hook's outcome is `allowed`.
 */
export function completionInput(): JobBeforeCompleteInput {
  return {
    job: { id: 'job_1', kind: 'commercial', valueCents: 750_000, status: 'in_progress' },
    evidence: {
      verifiedPhotoRefs: [{ id: 'ph_1' }, { id: 'ph_2' }, { id: 'ph_3' }],
      checklistComplete: true,
      supervisorApproval: { approved: true, approverId: 'user_9' },
    },
  };
}

export interface BenchHost {
  readonly eachform: EachformServer;
  readonly guard: GuardHook<JobBeforeCompleteInput>;
}

/** A server SDK instance talking to the runtime at `url` (warm-up on, as in production). */
export function createHost(url: string, keyId: string, secret: string): BenchHost {
  const eachform = createEachformServer({
    appId: APP_ID,
    environment: ENVIRONMENT,
    runtime: { url, keyId, secret },
    logger: { warn: () => undefined, error: () => undefined },
  });
  const guard = eachform.hook('job.beforeComplete', {
    version: '1.0.0',
    description: 'Reference completion guard (benchmark).',
    input: protocolSchema('job.beforeComplete@1.0.0.input'),
    mode: 'guard',
    failurePolicy: 'deny',
    deadlineMs: 100,
  });
  return { eachform, guard };
}

/** Trusted context for a benchmark tenant. */
export function contextFor(tenantId: string): TrustedContext {
  return { tenantId, actor: { id: 'user_1', roles: ['technician'] } };
}
