import 'server-only';
import {
  authorized,
  createAdaptiveServer,
  jsonSchema,
  protocolSchema,
  runtimeFromEnv,
  type InferValue,
  type ResolvedContext,
} from '@adaptive/server';
import { postgresStore } from '@adaptive/server/storage/postgres';

import { recordActionAudit } from './audit/action-audit.ts';
import type { Actor } from './auth/actor.ts';
import { authenticateRequest } from './auth/request-auth.ts';
import { getDb, getPool } from './db/client.ts';
import { getJobForActor } from './jobs/queries.ts';

// The app's Adaptive integration (server only): one slot, one read resource, one guard hook.
// Tenant and actor always come from the app's own session or API token, never from a request
// body. The runtime sidecar is reached over a private network; browsers only talk to
// /api/adaptive/slots.

const ID = { type: 'string', minLength: 1, maxLength: 128 } as const;
const COUNT = { type: 'integer', minimum: 0, maximum: 9_007_199_254_740_991 } as const;

const JobRef = jsonSchema({
  type: 'object',
  additionalProperties: false,
  required: ['jobId'],
  properties: { jobId: ID },
});

const JobViewSchema = jsonSchema({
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

/** Output of the `jobs.get` resource. */
export type JobView = InferValue<typeof JobViewSchema>;

/** The trusted context for an authenticated actor (external tenant id, user id, role) + the actor. */
export function trustedContextFor(actor: Actor): ResolvedContext<Actor> {
  return {
    tenantId: actor.tenantExternalId,
    actor: { id: actor.userId, roles: [actor.role] },
    host: actor,
  };
}

/** The app's public origin, e.g. `http://localhost:3000` for `next dev`. */
function appOrigin(): string {
  return process.env['APP_ORIGIN'] ?? 'http://localhost:3000';
}

export const adaptive = createAdaptiveServer({
  appId: 'app_fieldservice',
  environment: 'development',
  // ADAPTIVE_RUNTIME_URL/KEY_ID/SECRET. Without them every guarded completion fails closed.
  runtime: runtimeFromEnv(),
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
  // Feature records (the inspection checklist's answers) and action results, in the app's own
  // Postgres: table adaptive.feature_storage (migration 0005), through the app's pool, created
  // on first use (a build or the contract export has no database).
  storage: postgresStore({
    pool: {
      query: (text, values) => getPool().query(text, values),
      connect: () => getPool().connect(),
    },
    schema: 'adaptive',
  }),
  // One event per action call into the app's audit log.
  onAudit: recordActionAudit,
});

adaptive.resource('jobs.get', {
  version: '1.0.0',
  description: 'One job the signed-in user can see, with photo, checklist and approval status.',
  input: JobRef,
  output: JobViewSchema,
  permissions: ['jobs.read'],
  // The app's own access rule (tenant-scoped, technicians only their jobs), read once.
  authorize: async ({ host, input }) => {
    const details = await getJobForActor(getDb(), host, input.jobId);
    return details === null ? false : authorized(details);
  },
  resolve: ({ authorized: { job, photos, checklist, approval } }): JobView => ({
    id: job.id,
    kind: job.kind,
    valueCents: job.valueCents,
    status: job.status,
    photoCount: photos.length,
    verifiedPhotoCount: photos.filter((photo) => photo.verified).length,
    checklistComplete: checklist !== null,
    supervisorApproved: approval !== null,
  }),
});

export const beforeComplete = adaptive.hook('job.beforeComplete', {
  version: '1.0.0',
  description:
    'Runs inside the job completion transaction, with the job row locked, after the app checked access and status. Evidence comes from host records.',
  // Exactly the protocol's reference schema (and its generated type).
  input: protocolSchema('job.beforeComplete@1.0.0.input'),
  mode: 'guard',
  failurePolicy: 'deny',
  deadlineMs: 100,
  // The REST API's and the batch command's error codes for blocked completions.
  errorCodes: { denied: 'completion_blocked', unavailable: 'completion_unavailable' },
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
