import 'server-only';
import {
  authorized,
  createEachformServer,
  installationIndexFromEnv,
  jsonSchema,
  protocolSchema,
  runtimeFromEnv,
  type InferValue,
  type ResolvedContext,
} from '@eachform/server';
import { postgresStore } from '@eachform/server/storage/postgres';

import { recordActionAudit } from './audit/action-audit.ts';
import type { Actor } from './auth/actor.ts';
import { authenticateRequest } from './auth/request-auth.ts';
import { getDb, getPool } from './db/client.ts';
import { canAccessJobEvidence, canRecordEvidence, recordInspection } from './jobs/evidence.ts';
import { getJobForActor } from './jobs/queries.ts';

// The app's Eachform integration (server only): one slot, one read resource, one action, one
// guard hook, and feature storage. Tenant and actor always come from the app's own session or
// API token, never from a request body. The runtime sidecar is reached over a private network;
// browsers only talk to /api/eachform/slots and /api/eachform/submit.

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

export const eachform = createEachformServer({
  appId: 'fieldservice',
  environment: 'development',
  // EACHFORM_RUNTIME_URL/KEY_ID/SECRET. Without them every guarded completion fails closed.
  runtime: runtimeFromEnv(),
  // Managed mode only (opt-in): EACHFORM_TRUST_ROOT (the control plane's trust-root file) and
  // EACHFORM_ENVIRONMENT_ID. With both set, the SDK caches the signed installation index, so
  // during a runtime outage a tenant the index proves has no completion guard can still
  // complete jobs; everyone else still fails closed. Neither set (local mode, a build, the
  // contract export): undefined, and every outage fails closed as before.
  installationIndex: installationIndexFromEnv(),
  // Same authentication as the REST API: bearer token, or session cookie plus same-origin check.
  resolveContext: async (request) => {
    const auth = await authenticateRequest(getDb(), request);
    return auth.ok ? trustedContextFor(auth.actor) : null;
  },
  permissions: {
    'jobs.read': { description: 'Read a job of the current organization and its evidence status.' },
    'inspections.write': {
      description:
        "Record an installation inspection of a job the user works on (the job's checklist).",
    },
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
    // Stored identity, not a missed rename: the storage schema keeps its original name.
    schema: 'adaptive',
  }),
  // One event per action call into the app's audit log.
  onAudit: recordActionAudit,
});

eachform.resource('jobs.get', {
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

export const recordInspectionAction = eachform.action('jobs.recordInspection', {
  version: '1.0.0',
  description:
    "Records an installation inspection of a job the signed-in user works on. When panels, wiring and labels are all confirmed, the job's inspection checklist becomes complete in the app's own records; it is never withdrawn.",
  input: jsonSchema({
    type: 'object',
    additionalProperties: false,
    required: ['jobId', 'panelsSecured', 'wiringChecked', 'labelsApplied'],
    properties: {
      jobId: ID,
      panelsSecured: { type: 'boolean' },
      wiringChecked: { type: 'boolean' },
      labelsApplied: { type: 'boolean' },
    },
  }),
  output: jsonSchema({
    type: 'object',
    additionalProperties: false,
    required: ['checklistComplete'],
    properties: { checklistComplete: { type: 'boolean' } },
  }),
  permissions: ['inspections.write'],
  // The app's writer rule for the checklist: the job's technician, or a supervisor or admin of
  // the organization, on an open job. recordInspection checks again under the job row lock.
  authorize: async ({ host, input }) => canRecordEvidence(host, input.jobId),
  run: async ({ host, input: { jobId, ...items } }) => ({
    checklistComplete: (await recordInspection(host, jobId, items)) !== null,
  }),
});

export const beforeComplete = eachform.hook('job.beforeComplete', {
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

eachform.slot('job.details.sidebar', {
  version: '1.0.0',
  description: 'Sidebar of the job details page. The context is a hint; the job is re-resolved.',
  context: JobRef,
  permissions: ['jobs.read', 'inspections.write'],
  // Host-side allowlists: panels in this slot may only read these resources and trigger these
  // actions, whatever the runtime says.
  resources: ['jobs.get'],
  actions: ['jobs.recordInspection'],
  // Feature records about a job (record id = job id) follow the app's own evidence rule: read when
  // the user can see the job, write when they can see it and it is still open. Only this
  // feature's inspections collection may be used here (ADR-0012).
  records: {
    authorize: ({ host, id, access }) => canAccessJobEvidence(host, id, access),
    collections: { 'installation-compliance': ['inspections'] },
  },
});
