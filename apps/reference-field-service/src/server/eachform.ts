import 'server-only';
import {
  authorized,
  createEachformServer,
  denied,
  guardFleetFromEnv,
  installationIndexFromEnv,
  jsonSchema,
  protocolSchema,
  runtimeFromEnv,
  type InferValue,
  type RecordOperation,
} from '@eachform/server';
import { postgresStore } from '@eachform/server/storage/postgres';
import type { StudioHandlers } from '@eachform/server/studio';

import { recordActionAudit } from './audit/action-audit.ts';
import type { Actor } from './auth/actor.ts';
import { authenticateRequest } from './auth/request-auth.ts';
import { getDb, getPool } from './db/client.ts';
import { appOrigin, trustedContextFor } from './eachform-context.ts';
import { registerMainNavigation } from './eachform-navigation.ts';
import { registerJobRegion } from './eachform-regions.ts';
import {
  canAccessJobEvidence,
  canRecordEvidence,
  jobEvidenceAccess,
  recordInspection,
} from './jobs/evidence.ts';
import { addInternalNote, canAddInternalNote } from './jobs/notes.ts';
import { canApproveJobs, canOpenFeaturePages } from './jobs/permissions.ts';
import { getJobForActor, listJobsForActor } from './jobs/queries.ts';
import { PEOPLE_LIMIT, listPeopleForActor } from './people.ts';

// The app's Eachform integration (server only): one slot, one page surface with a navigation
// placement, three read resources, two actions, one guard hook, and feature storage. Tenant and actor always come from the app's own session or
// API token, never from a request body. The runtime sidecar is reached over a private network;
// browsers only talk to /api/eachform/* (one route: app/api/eachform/[...eachform]/route.ts,
// served by eachform.handler).

const ID = { type: 'string', minLength: 1, maxLength: 128 } as const;

/** Why a feature record about a completed job is refused, by operation (shown by the form). */
const COMPLETED_JOB: Partial<Record<string, string>> = {
  create: 'This job is completed, so nothing new can be added to it.',
  update: 'This job is completed, so what’s kept about it can’t be changed.',
};
/**
 * The job-anchored access class's rule, for feature pages and job-page panels alike: feature
 * records anchored to a job follow the app's own rule for data kept about a job
 * (canAccessJobEvidence).
 */
async function authorizeJobAnchored({
  host,
  tenantId,
  operation,
  anchor,
}: {
  readonly host: Actor;
  readonly tenantId: string;
  readonly operation: RecordOperation;
  readonly anchor: string | null;
}): Promise<boolean | ReturnType<typeof denied>> {
  if (host.tenantExternalId !== tenantId) return false;
  if (anchor === null) return operation === 'list';
  if (operation === 'transition') {
    return canApproveJobs(host.role) && (await canAccessJobEvidence(host, anchor, 'read'));
  }
  const access = operation === 'read' || operation === 'list' ? 'read' : 'write';
  const decision = await jobEvidenceAccess(host, anchor, access);
  // A completed job is visible, so say why the form is refused (shown next to it).
  if (decision === 'completed') {
    return denied(COMPLETED_JOB[operation] ?? 'This job is completed.');
  }
  return decision === 'allowed';
}

const COUNT = { type: 'integer', minimum: 0, maximum: 9_007_199_254_740_991 } as const;
/** A feature record id (protocol `recordId`). */
const RECORD_ID = {
  type: 'string',
  minLength: 1,
  maxLength: 64,
  pattern: '^[A-Za-z0-9_-]+$',
} as const;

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

const JOB_STATUS = { enum: ['scheduled', 'in_progress', 'completed'] } as const;

const JobListInput = jsonSchema({
  type: 'object',
  additionalProperties: false,
  properties: {
    status: JOB_STATUS,
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  },
});

const JobListSchema = jsonSchema({
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      maxItems: 50,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'title',
          'kind',
          'valueCents',
          'status',
          'customerName',
          'scheduledFor',
          'technicianName',
        ],
        properties: {
          id: ID,
          title: { type: 'string', maxLength: 200 },
          kind: { enum: ['commercial', 'standard'] },
          valueCents: COUNT,
          status: JOB_STATUS,
          customerName: { type: 'string', maxLength: 200 },
          scheduledFor: { type: 'string', maxLength: 32 },
          // Empty when no technician is assigned.
          technicianName: { type: 'string', maxLength: 200 },
        },
      },
    },
  },
});

/** Most jobs one `jobs.list` call returns. */
const JOB_LIST_LIMIT = 50;

const ROLE = { enum: ['technician', 'supervisor', 'admin'] } as const;

const PeopleSchema = jsonSchema({
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      maxItems: PEOPLE_LIMIT,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'name', 'role'],
        properties: { id: ID, name: { type: 'string', maxLength: 200 }, role: ROLE },
      },
    },
  },
});

export { trustedContextFor } from './eachform-context.ts';

let studioSource: (() => StudioHandlers | undefined) | undefined;

/**
 * Registers the Studio relay (`app/api/eachform/[...eachform]/route.ts` does). Not imported here:
 * its authoring imports JSON plans, which the plain-Node scripts that load this module (contract
 * export, complete-jobs) cannot import.
 */
export function useStudio(source: () => StudioHandlers | undefined): void {
  studioSource = source;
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
  // Mandatory completion guard through a fleet of runtime instances (ADR-0021):
  // EACHFORM_GUARD_FLEET="a=http://127.0.0.1:7171,b=http://127.0.0.1:7172" (same key as above).
  // Only organizations with a guard_enforcement row use it (see eachform/guard-enforcement.ts).
  guardFleet: guardFleetFromEnv(),
  // Same authentication as the REST API: bearer token, or session cookie plus same-origin check.
  resolveContext: async (request) => {
    const auth = await authenticateRequest(getDb(), request);
    return auth.ok ? trustedContextFor(auth.actor) : null;
  },
  // The app's roles, described for feature authoring (ADR-0023): the words a page audience may
  // use. Descriptive only: who may do what stays the app's own rules below.
  roles: {
    technician: { description: 'Field technician: sees and works only the jobs assigned to them.' },
    supervisor: {
      description:
        'Supervisor: sees every job of the organization, approves jobs and opens feature pages.',
    },
    admin: {
      description:
        'Organization administrator: everything a supervisor can do, plus Studio and settings.',
    },
  },
  permissions: {
    'jobs.read': { description: 'Read a job of the current organization and its evidence status.' },
    'inspections.write': {
      description:
        "Record an installation inspection of a job the user works on (the job's checklist).",
    },
    'jobs.notes.write': {
      description: 'Add an internal (staff-only) note to a job the user can see.',
    },
  },
  // The browser slot route only accepts this exact origin (no Host-header guessing, so DNS
  // rebinding can't pass). Set APP_ORIGIN to the app's public origin in every environment.
  slotRoute: { allowedOrigins: [appOrigin()] },
  // /api/eachform/studio/*: our own relay (src/server/studio.ts: admins only, the app's
  // authoring), which the route registers; 503 studio_not_configured without it or without
  // EACHFORM_STUDIO_URL and _BROKER_TOKEN.
  studio: { handlers: () => studioSource?.() },
  // Feature records (the inspection checklist's answers) and action results, in the app's own
  // Postgres: table eachform.feature_storage (migration 0005), through the app's pool, created
  // on first use (a build or the contract export has no database).
  storage: postgresStore({
    pool: {
      query: (text, values) => getPool().query(text, values),
      connect: () => getPool().connect(),
    },
    schema: 'eachform',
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
  catalog: {
    authorable: true,
    meaning:
      'valueCents is the quoted job value in US cents. status scheduled and in_progress are open work; completed is closed.',
    relationships: [{ type: 'names', field: '/jobId', entity: 'job' }],
    // Everyone may ask; technicians only see the jobs assigned to them.
    roles: ['technician', 'supervisor', 'admin'],
  },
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

eachform.resource('jobs.list', {
  version: '1.0.0',
  description:
    'Jobs the signed-in user can see, by scheduled date: technicians their assigned jobs, supervisors and admins every job of the organization. Optionally one status; at most 50.',
  input: JobListInput,
  output: JobListSchema,
  permissions: ['jobs.read'],
  catalog: {
    authorable: true,
    meaning:
      'valueCents is the quoted job value in US cents. status scheduled and in_progress are open work; completed is closed. scheduledFor is a calendar date (YYYY-MM-DD); technicianName is empty when nobody is assigned.',
    // Jobs are named by their title: a feature's job reference field offers and shows these.
    relationships: [
      {
        type: 'names',
        field: '/items/id',
        entity: 'job',
        label: '/items/title',
        target: 'resource:jobs.get',
      },
    ],
    roles: ['technician', 'supervisor', 'admin'],
  },
  // The app's own visibility rule is the query itself (tenant-scoped, technicians only their
  // jobs), so there is nothing to refuse up front.
  authorize: () => true,
  resolve: async ({ host, input }) => {
    const jobs = await listJobsForActor(getDb(), host);
    const items = jobs
      .filter((job) => input.status === undefined || job.status === input.status)
      .slice(0, input.limit ?? JOB_LIST_LIMIT)
      .map((job) => ({
        id: job.id,
        title: job.title,
        kind: job.kind,
        valueCents: job.valueCents,
        status: job.status,
        customerName: job.customerName,
        scheduledFor: job.scheduledFor,
        technicianName: job.technicianName ?? '',
      }));
    return { items };
  },
});

// The people of the organization, by name: what a feature's person field (an assignee) offers
// and shows (ADR-0035). Reading who works the organization's jobs is part of reading jobs, so
// it needs jobs.read; the list is always the signed-in user's own organization.
eachform.resource('users.list', {
  version: '1.0.0',
  description: 'The people of the signed-in user’s organization, by name, with their role.',
  input: jsonSchema({ type: 'object', additionalProperties: false, properties: {} }),
  output: PeopleSchema,
  permissions: ['jobs.read'],
  catalog: {
    authorable: true,
    meaning: 'Each item is a member of the organization: a technician, supervisor or admin.',
    relationships: [{ type: 'names', field: '/items/id', entity: 'user', label: '/items/name' }],
    roles: ['technician', 'supervisor', 'admin'],
  },
  authorize: () => true,
  resolve: async ({ host }) => ({ items: await listPeopleForActor(getDb(), host) }),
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
  // Offered to feature plans (ADR-0026) so a plan's checklist workflow records the real host
  // checklist the completion guard reads: the app keeps its own writer rule below.
  catalog: {
    authorable: true,
    meaning:
      "panelsSecured, wiringChecked and labelsApplied are the three items of the installation checklist; only when all three are true does the job's checklist become complete.",
    relationships: [{ type: 'names', field: '/jobId', entity: 'job', target: 'resource:jobs.get' }],
    effect: {
      description:
        "When all three items are confirmed, marks the job's checklist complete in the app's own records (job_checklists), at most once and never withdrawn; otherwise writes nothing.",
    },
    // The job's technician, or a supervisor or admin of the organization (the app checks the job).
    roles: ['technician', 'supervisor', 'admin'],
  },
  // The app's writer rule for the checklist: the job's technician, or a supervisor or admin of
  // the organization, on an open job. recordInspection checks again under the job row lock.
  authorize: async ({ host, input }) => canRecordEvidence(host, input.jobId),
  run: async ({ host, input: { jobId, ...items } }) => ({
    checklistComplete: (await recordInspection(host, jobId, items)) !== null,
  }),
});

export const addInternalNoteAction = eachform.action('jobs.addInternalNote', {
  version: '1.0.0',
  description:
    'Adds an internal (staff-only) note to a job the signed-in user can see, whatever its status.',
  input: jsonSchema({
    type: 'object',
    additionalProperties: false,
    required: ['jobId', 'text'],
    properties: { jobId: ID, text: { type: 'string', minLength: 1, maxLength: 500 } },
  }),
  output: jsonSchema({
    type: 'object',
    additionalProperties: false,
    required: ['noteId'],
    properties: { noteId: { type: 'string', maxLength: 64 } },
  }),
  permissions: ['jobs.notes.write'],
  catalog: {
    authorable: true,
    meaning: 'text is shown to staff of the organization only, never to the customer.',
    relationships: [{ type: 'names', field: '/jobId', entity: 'job', target: 'resource:jobs.get' }],
    effect: {
      description:
        "Writes one note on the job in the app's own records (job_notes); notes are never changed or removed.",
    },
    // Whoever can see the job (the app checks the job on every call).
    roles: ['technician', 'supervisor', 'admin'],
  },
  // The app's rule: whoever can see the job may note on it; addInternalNote checks again in its
  // transaction and writes at most one note per request key (a unique column).
  authorize: async ({ host, input }) => canAddInternalNote(host, input.jobId),
  run: async ({ host, input, idempotencyKey }) => ({
    noteId: (await addInternalNote(host, input.jobId, input.text, idempotencyKey)).id,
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
  // Feature plans may attach deny-only rules here (ADR-0022): who may complete a job at all stays
  // the app's own rule, and the evidence fields are the app's verified records.
  catalog: {
    authorable: true,
    meaning:
      'A rule can only block completion, never allow one the app refuses. valueCents is the job value in US cents (500000 is $5,000.00); verifiedPhotoRefs are photos the app verified; checklistComplete means the app recorded a complete inspection checklist; supervisorApproval is the latest supervisor decision, or null.',
  },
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
  // A panel a tenant's own feature puts on the job page (Studio "Add something here") reads and
  // lists its records about this job through the same job-anchored rule as feature pages; adding
  // or editing them stays on a feature page the panel links to.
  accessClasses: {
    'job-anchored': {
      description:
        'Records about this job: visible to whoever can see the job. Panels only read and list them; forms are on feature pages.',
      anchor: { entity: 'job', context: 'jobId' },
      operations: ['read', 'list'],
      authorize: authorizeJobAnchored,
    },
  },
  catalog: {
    authorable: true,
    meaning:
      'A panel in the sidebar of one job page, beside the job details, for everyone who can open that job. The context names the job shown.',
    relationships: [{ type: 'names', field: '/jobId', entity: 'job', target: 'resource:jobs.get' }],
  },
});

// Feature pages under /custom/<path> (a child page under its parent's, ADR-0039), listed in the
// main navigation. Registered once: pages and
// their navigation entries come from installations, with no app code per feature. The route
// context is a hint (an optional job id and record id), re-authorized by the resources that read
// it and, for feature records, by the access class below.
eachform.pageSurface('custom.page', {
  version: '1.0.0',
  description:
    'A feature page of the signed-in app at /custom/<slug>, with an optional job id (?jobId=) and record id (?recordId=) from the URL. Pages read only the listed resources, and read and write feature records only through the job-anchored access class.',
  context: jsonSchema({
    type: 'object',
    additionalProperties: false,
    properties: { jobId: ID, recordId: RECORD_ID },
  }),
  permissions: ['jobs.read'],
  resources: ['jobs.list', 'jobs.get', 'users.list'],
  // Actions a page's action sequence may run (ADR-0018); each installation is granted their
  // permissions separately. jobs.recordInspection: the checklist workflow of a plan (ADR-0026).
  actions: ['jobs.addInternalNote', 'jobs.recordInspection'],
  navigation: { placement: 'main', description: 'The main navigation of the signed-in app.' },
  recordContext: 'recordId',
  // Feature records anchored to a job follow the app's own rule for data kept about a job
  // (canAccessJobEvidence): read and list when the job is visible to the user, create and update
  // when it is also still open; transition (one state field) for supervisors and admins on any
  // job they can see. Registered once for every feature (ADR-0016, ADR-0018). An unanchored list
  // (e.g. across jobs) is allowed only as a list: each record in it is then checked for `read`
  // with its own job.
  accessClasses: {
    'job-anchored': {
      description:
        'Records about one job of the organization: visible to whoever can see the job, editable while the job is not completed; supervisors and admins may move a state field (transition) also after completion.',
      anchor: { entity: 'job', context: 'jobId' },
      operations: ['read', 'list', 'create', 'update', 'transition'],
      // A transition moves one state field of a record (e.g. resolving an issue), also once the
      // job is completed: that is a supervisor's call (ADR-0018).
      roles: { transition: ['supervisor', 'admin'] },
      // What authorizeJobAnchored refuses for create and update (ADR-0039): feature lists then
      // offer their "add a record about this job" links only on jobs that are not completed.
      // Presentation only: the rule above still decides every write.
      writable: {
        field: 'status',
        not: ['completed'],
        description: 'Records about a job can be added and changed while the job is not completed.',
      },
      authorize: authorizeJobAnchored,
    },
  },
  // The app's rule for feature pages, for listing and opening alike: organization-wide pages
  // are for supervisors and admins of the organization the session is in.
  authorize: ({ host, tenantId }) =>
    host.tenantExternalId === tenantId && canOpenFeaturePages(host.role),
  catalog: {
    authorable: true,
    relationships: [{ type: 'names', field: '/jobId', entity: 'job', target: 'resource:jobs.get' }],
    // What canOpenFeaturePages admits: a page audience can only narrow it.
    roles: ['supervisor', 'admin'],
  },
});

// The job page's main column as a replaceable region of three host blocks (ADR-0031,
// src/server/eachform-regions.ts): one more slot and three components in the contract.
registerJobRegion(eachform);

// The header's main navigation as a host menu (ADR-0041, src/server/eachform-navigation.ts):
// one more slot in the contract. Registered after custom.page, whose feature pages it lists.
registerMainNavigation(eachform);
