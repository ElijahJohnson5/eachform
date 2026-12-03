import 'server-only';
import { createAdaptiveServer, jsonSchema, type TrustedContext } from '@adaptive/server';

import { selfContainedProtocolSchema } from './adaptive/protocol-schema.ts';
import type { Actor } from './auth/actor.ts';
import { authenticateRequest } from './auth/request-auth.ts';
import { getDb } from './db/client.ts';
import type { JobKind } from './db/schema.ts';
import { getJobForActor } from './jobs/queries.ts';

// The app's Adaptive integration (server only): one slot, one read resource, one guard hook.
// Tenant and actor always come from the app's own session or API token, never from a request
// body. The runtime sidecar is reached over a private network; browsers only talk to
// /api/adaptive/slots.

/** `job.beforeComplete` 1.0.0 input: exactly the protocol's reference schema. */
export interface CompletionSnapshot {
  readonly job: { id: string; kind: JobKind; valueCents: number; status: string };
  readonly evidence: {
    verifiedPhotoRefs: { id: string }[];
    checklistComplete: boolean;
    supervisorApproval: { approved: boolean; approverId: string } | null;
  };
}

/** Output of the `jobs.get` resource. */
export interface JobView {
  readonly id: string;
  readonly kind: JobKind;
  readonly valueCents: number;
  readonly status: string;
  readonly photoCount: number;
  readonly verifiedPhotoCount: number;
  readonly checklistComplete: boolean;
  readonly supervisorApproved: boolean;
}

const ID = { type: 'string', minLength: 1, maxLength: 128 } as const;
const COUNT = { type: 'integer', minimum: 0, maximum: 9_007_199_254_740_991 } as const;

const JobRef = jsonSchema<{ jobId: string }>({
  type: 'object',
  additionalProperties: false,
  required: ['jobId'],
  properties: { jobId: ID },
});

const JobViewSchema = jsonSchema<JobView>({
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'kind',
    'valueCents',
    'status',
    'photoCount',
    'verifiedPhotoCount',
    'checklistComplete',
    'supervisorApproved',
  ],
  properties: {
    id: ID,
    kind: { enum: ['commercial', 'standard'] },
    valueCents: COUNT,
    status: { type: 'string', maxLength: 32 },
    photoCount: COUNT,
    verifiedPhotoCount: COUNT,
    checklistComplete: { type: 'boolean' },
    supervisorApproved: { type: 'boolean' },
  },
});

// The host actor behind each trusted context the slot route resolved, so resource resolvers can
// apply the app's own access rules (the SDK hands them the context object it got back).
const hostActors = new WeakMap<TrustedContext, Actor>();

/** The trusted context for an authenticated actor: external tenant id, user id and role. */
export function trustedContextFor(actor: Actor): TrustedContext {
  const context = {
    tenantId: actor.tenantExternalId,
    actor: { id: actor.userId, roles: [actor.role] },
  };
  hostActors.set(context, actor);
  return context;
}

function runtimeFromEnv() {
  const url = process.env['ADAPTIVE_RUNTIME_URL'];
  const keyId = process.env['ADAPTIVE_RUNTIME_KEY_ID'];
  const secret = process.env['ADAPTIVE_RUNTIME_SECRET'];
  if (!url || !keyId || !secret) {
    // Without a runtime every guarded completion fails closed and slots render nothing.
    console.warn('adaptive: ADAPTIVE_RUNTIME_URL/KEY_ID/SECRET not set; guards will fail closed');
    return undefined;
  }
  return { url, keyId, secret };
}

const runtime = runtimeFromEnv();

/** The app's public origin, e.g. `http://localhost:3000` for `next dev`. */
function appOrigin(): string {
  return process.env['APP_ORIGIN'] ?? 'http://localhost:3000';
}

export const adaptive = createAdaptiveServer({
  appId: 'app_fieldservice',
  environment: 'development',
  ...(runtime === undefined ? {} : { runtime }),
  // Same authentication as the REST API: bearer token, or session cookie plus same-origin check.
  resolveContext: async (request) => {
    const auth = await authenticateRequest(getDb(), request);
    return auth.ok ? trustedContextFor(auth.actor) : null;
  },
  permissions: {
    'jobs.read': { description: 'Read a job of the current organization and its evidence status.' },
  },
  // The browser slot route only accepts this exact origin (no Host-header guessing, so DNS
  // rebinding can't pass). Set APP_ORIGIN to the app's public origin in every environment.
  slotRoute: { allowedOrigins: [appOrigin()] },
});

adaptive.resource('jobs.get', {
  version: '1.0.0',
  description: 'One job the signed-in user can see, with photo, checklist and approval status.',
  input: JobRef,
  output: JobViewSchema,
  permissions: ['jobs.read'],
  authorize: async ({ context, input }) => (await readJob(context, input.jobId)) !== null,
  resolve: async ({ context, input }): Promise<JobView | null> => {
    const details = await readJob(context, input.jobId);
    if (details === null) return null;
    const { job, photos, checklist, approval } = details;
    return {
      id: job.id,
      kind: job.kind,
      valueCents: job.valueCents,
      status: job.status,
      photoCount: photos.length,
      verifiedPhotoCount: photos.filter((photo) => photo.verified).length,
      checklistComplete: checklist !== null,
      supervisorApproved: approval !== null,
    };
  },
});

/** The job if the context's host actor may see it (tenant-scoped by `getJobForActor`). */
function readJob(context: TrustedContext, jobId: string) {
  const actor = hostActors.get(context);
  if (actor === undefined || actor.tenantExternalId !== context.tenantId) return null;
  return getJobForActor(getDb(), actor, jobId);
}

export const beforeComplete = adaptive.hook('job.beforeComplete', {
  version: '1.0.0',
  description:
    'Runs inside the job completion transaction, with the job row locked, after the app checked access and status. Evidence comes from host records.',
  input: jsonSchema<CompletionSnapshot>(
    selfContainedProtocolSchema('reference/job.beforeComplete@1.0.0.input.schema.json'),
  ),
  mode: 'guard',
  failurePolicy: 'deny',
  deadlineMs: 100,
});

adaptive.slot('job.details.sidebar', {
  version: '1.0.0',
  description: 'Sidebar of the job details page. The context is a hint; the job is re-resolved.',
  context: JobRef,
  permissions: ['jobs.read'],
  // Host-side allowlist: panels in this slot may only request these resources, whatever the
  // runtime says.
  resources: ['jobs.get'],
});
