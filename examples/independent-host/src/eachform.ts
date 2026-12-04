// Eachform Level 1 integration (server only): one read resource and one slot, authorized by the
// host's own session and access rule. No storage, actions or guards.
import { authorized, createEachformServer, jsonSchema, runtimeFromEnv } from '@eachform/server';

import { findJobForUser, sessionUser } from './app.ts';
import type { User } from './app.ts';

// The app's public origin, exactly as browsers send `Origin`. Defaults to the dev server's address,
// so the contract export (which runs before `.eachform/dev.env` exists) configures the slot route too.
export const appOrigin =
  process.env['APP_ORIGIN'] ?? `http://127.0.0.1:${process.env['PORT'] ?? 3310}`;

export const eachform = createEachformServer<User>({
  appId: 'acme-jobs',
  environment: 'development',
  // EACHFORM_RUNTIME_URL, EACHFORM_RUNTIME_KEY_ID, EACHFORM_RUNTIME_SECRET (server only).
  runtime: runtimeFromEnv(),
  // Tenant and actor come from the host's verified session, never from the browser.
  resolveContext: (request) => {
    const user = sessionUser(request.headers.get('cookie'));
    return (
      user && { tenantId: user.tenantId, actor: { id: user.id, roles: [user.role] }, host: user }
    );
  },
  slotRoute: { allowedOrigins: [appOrigin] },
  permissions: { 'jobs.read': { description: 'Read a job of the current organization.' } },
});

const JobRef = jsonSchema({
  type: 'object',
  additionalProperties: false,
  required: ['jobId'],
  properties: { jobId: { type: 'string', minLength: 1, maxLength: 128 } },
});

eachform.resource('jobs.get', {
  version: '1.0.0',
  description: 'One job the signed-in user may read.',
  input: JobRef,
  output: jsonSchema({
    type: 'object',
    additionalProperties: false,
    required: ['id', 'kind', 'valueCents', 'status'],
    properties: {
      id: { type: 'string', minLength: 1, maxLength: 128 },
      kind: { enum: ['commercial', 'standard'] },
      valueCents: { type: 'integer', minimum: 0, maximum: 9007199254740991 },
      status: { type: 'string', maxLength: 32 },
    },
  }),
  permissions: ['jobs.read'],
  authorize: ({ host, input }) => {
    const job = findJobForUser(host, input.jobId);
    return job === undefined ? false : authorized(job);
  },
  resolve: ({ authorized: job }) => ({
    id: job.id,
    kind: job.kind,
    valueCents: job.valueCents,
    status: job.status,
  }),
});

eachform.slot('job.details.sidebar', {
  version: '1.0.0',
  description: 'Sidebar of the job page. The context is a hint; the job is re-authorized.',
  context: JobRef,
  permissions: ['jobs.read'],
  resources: ['jobs.get'],
});
